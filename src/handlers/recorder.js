// src/handlers/recorder.js
// ─────────────────────────────────────────────────────────────────────────────
// Enregistrement automatique des lives Twitch.
//
// Principe (inchangé, éprouvé) : streamlink résout l'URL du flux HLS (yt-dlp en
// secours), ffmpeg la copie BRUTE (aucun ré-encodage → CPU quasi nul) en petits
// segments MPEG-TS. Chaque segment terminé est immédiatement traité puis
// supprimé du dossier de travail : on n'a jamais plus de 1-2 segments en
// attente sur le disque, quelle que soit la durée du live.
//
// NOUVEAU depuis la migration Oracle : la destination des segments est gérée
// par `storage.js`.
//   • mode "local" (défaut) : les segments sont concaténés à la volée dans UN
//     SEUL fichier par session sur le disque de la VM, remuxé en .mp4 propre à
//     la fin du live. Plus de centaines de petits fichiers à recoller à la main.
//   • mode "b2"   : comportement historique (upload segment par segment).
//   • mode "both" : les deux (copie hors-site).
//
// Le MPEG-TS se concatène octet par octet sans perte : si le bot crashe en
// plein live, le fichier déjà écrit reste lisible intégralement.
// ─────────────────────────────────────────────────────────────────────────────

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  STORAGE_MODE, LOCAL_ENABLED, B2_ENABLED,
  WORK_DIR, VOD_DIR,
  ensureDirs, localSessionDir, appendChunkLocally, finalizeLocalSession,
  uploadToB2, deleteB2Prefix, enforceRetention, checkSpaceBeforeStart,
  freeSpaceBytes, humanBytes,
} from './storage.js';
import { tFor, M, resolveMsg } from '../utils/lang.js';
import { t as tEN } from '../locales/index.js';

console.log(`[Recorder] Module loaded — build 2026-11 (Oracle / storage "${STORAGE_MODE}")`);

const SEGMENT_SECONDS = parseInt(process.env.RECORD_SEGMENT_SECONDS || '120', 10);
const MAX_WORK_MB = parseInt(process.env.RECORD_MAX_LOCAL_MB || '512', 10);
const MAX_WORK_BYTES = MAX_WORK_MB * 1024 * 1024;
const POLL_INTERVAL_MS = 8000;

/**
 * Qualité demandée à streamlink, dans l'ordre de préférence.
 * `720p60,720p,best` divise par ~2 le poids d'un live par rapport à `best`
 * (source 1080p60) sans différence visible sur un replay. C'est LE réglage
 * qui protège le quota disque. Mets `best` si tu veux la qualité source.
 */
const QUALITY = process.env.RECORD_QUALITY || '720p60,720p,best';

/** Durée maximale d'une session en heures (0 = illimité). Garde-fou anti-quota. */
const MAX_HOURS = parseFloat(process.env.RECORD_MAX_HOURS || '0');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

// twitchLogin -> état de session (une seule instance même si plusieurs serveurs
// Discord suivent le même streamer)
const sessions = new Map();

ensureDirs();

// ─── Résolution de l'URL du flux ─────────────────────────────────────────────

function runResolver(cmd, args, label, login) {
  return new Promise((resolve) => {
    console.log(`[Recorder] [${label}] ${cmd} ${args.join(' ')}`);
    let p;
    try {
      p = spawn(cmd, args);
    } catch (e) {
      console.error(`[Recorder] [${label}] Lancement impossible : ${e.message}`);
      return resolve(null);
    }
    let out = '';
    let errOut = '';
    p.stdout.on('data', d => { out += d.toString(); });
    p.stderr.on('data', d => { errOut += d.toString(); });
    p.on('close', (code) => {
      const url = out.trim().split('\n')[0];
      if (code === 0 && url.startsWith('http')) {
        console.log(`[Recorder] [${label}] URL resolved for ${login}`);
        resolve(url);
      } else {
        console.error(`[Recorder] [${label}] Failed for ${login} (code ${code}): ${errOut.slice(-400)}`);
        resolve(null);
      }
    });
    p.on('error', (e) => {
      console.error(`[Recorder] [${label}] Erreur de processus : ${e.message}`);
      resolve(null);
    });
  });
}

/** Déduit une hauteur max depuis RECORD_QUALITY, pour le repli yt-dlp. */
function qualityHeight() {
  const m = QUALITY.match(/(\d{3,4})p/);
  return m ? parseInt(m[1], 10) : null;
}

async function getStreamUrl(login) {
  const viaStreamlink = await runResolver('streamlink', [
    '--twitch-disable-ads',
    '--retry-streams', '5',
    '--retry-max', '3',
    '--stream-url',
    `twitch.tv/${login}`,
    QUALITY,
  ], 'streamlink', login);
  if (viaStreamlink) return viaStreamlink;

  console.warn(`[Recorder] streamlink failed for ${login}, falling back to yt-dlp...`);
  const h = qualityHeight();
  const format = h ? `b[height<=?${h}]/b` : 'b';
  return runResolver('yt-dlp', ['-g', '-f', format, `https://twitch.tv/${login}`], 'yt-dlp', login);
}

// ─── Traitement des segments terminés ────────────────────────────────────────

function workDirSizeBytes(dir) {
  try {
    return fs.readdirSync(dir).reduce((sum, f) => {
      try { return sum + fs.statSync(path.join(dir, f)).size; } catch { return sum; }
    }, 0);
  } catch {
    return 0;
  }
}

async function processFinishedSegments(session, notify, keepLatest) {
  if (session.cancelled) { // session annulée (/alertes skip-record) : on jette tout, rien n'est écrit ni envoyé
    try { for (const f of fs.readdirSync(session.workDir)) fs.rmSync(path.join(session.workDir, f), { force: true }); } catch {}
    return;
  }
  let files;
  try {
    files = fs.readdirSync(session.workDir)
      .filter(f => f.startsWith('chunk_') && f.endsWith('.ts'))
      .sort();
  } catch {
    return;
  }
  if (!files.length) return;

  // Pendant que ffmpeg tourne, le dernier fichier est encore en cours d'écriture.
  const candidates = keepLatest ? files.slice(0, -1) : files;

  for (const f of candidates) {
    const full = path.join(session.workDir, f);
    let size = 0;
    try { size = fs.statSync(full).size; } catch { continue; }

    if (size < 100_000) { // segment avorté
      try { fs.unlinkSync(full); } catch {}
      continue;
    }

    session.chunkCounter = (session.chunkCounter || 0) + 1;
    let keepFile = false;

    // 1. Concaténation locale
    if (LOCAL_ENABLED) {
      try {
        const written = appendChunkLocally(session.localFile, full);
        session.bytesWritten = (session.bytesWritten || 0) + written;
      } catch (e) {
        console.error(`[Recorder] Local write failed for ${f}: ${e.message}`);
        keepFile = true;
      }
    }

    // 2. Copie hors-site Backblaze
    if (B2_ENABLED) {
      const remote = `TwitchVODs/${session.login}/${session.label}/chunk_${String(session.chunkCounter).padStart(5, '0')}.ts`;
      const ok = await uploadToB2(full, remote, notify);
      if (!ok && !LOCAL_ENABLED) keepFile = true; // B2 seul : on ne jette pas le segment
      if (ok) session.b2Uploaded = (session.b2Uploaded || 0) + 1;
    }

    if (!keepFile) {
      try { fs.unlinkSync(full); } catch {}
    }
  }
}

/**
 * Sérialise les passages de traitement : sans ça, si un upload dure plus
 * longtemps que l'intervalle de poll, deux passages peuvent traiter puis
 * supprimer le même fichier en même temps (→ ENOENT, segments perdus).
 */
function queueSegmentProcessing(session, notify, keepLatest) {
  session.segmentQueue = (session.segmentQueue || Promise.resolve())
    .then(() => processFinishedSegments(session, notify, keepLatest))
    .catch(e => console.error('[Recorder] Traitement des segments :', e.message));
  return session.segmentQueue;
}

// ─── Boucle ffmpeg ───────────────────────────────────────────────────────────

function recordOnce(login, session, notify) {
  return new Promise(async (resolve) => {
    const url = await getStreamUrl(login);
    if (!url || session.stopping) return resolve(false);

    const outputPattern = path.join(session.workDir, 'chunk_%Y%m%d_%H%M%S.ts');
    const args = [
      '-hide_banner', '-loglevel', 'warning',
      '-user_agent', USER_AGENT,
      '-reconnect', '1', '-reconnect_at_eof', '1', '-reconnect_streamed', '1',
      '-reconnect_on_network_error', '1', '-reconnect_delay_max', '30',
      '-fflags', '+discardcorrupt+genpts',
      '-i', url,
      '-c', 'copy',
      '-f', 'segment',
      '-segment_format', 'mpegts',
      '-segment_time', String(SEGMENT_SECONDS),
      '-reset_timestamps', '1', '-strftime', '1',
      outputPattern,
    ];

    console.log(`[Recorder] [ffmpeg] Starting for ${login} (quality "${QUALITY}", segments ${SEGMENT_SECONDS}s)`);
    const ff = spawn('ffmpeg', args);
    session.currentFf = ff;

    let ffStderr = '';
    ff.stderr.on('data', d => { ffStderr = (ffStderr + d.toString()).slice(-4000); });

    // Ce poll ne fait que lire le disque et déclencher les traitements en tâche
    // de fond : ffmpeg continue de recevoir le flux sans jamais être bloqué.
    const poll = setInterval(() => {
      // Garde-fou 1 : le dossier de travail ne doit pas s'accumuler
      if (workDirSizeBytes(session.workDir) > MAX_WORK_BYTES) {
        console.warn(`[Recorder] Work folder full for ${login} (${MAX_WORK_MB} MB) — pausing while it catches up.`);
        ff.kill('SIGTERM');
      }

      // Garde-fou 2 : espace disque réel
      if (LOCAL_ENABLED && freeSpaceBytes() < 2 * 1024 ** 3) {
        console.error('[Recorder] Less than 2 GB free on disk — stopping the recording.');
        notify(M('rec_disk_full'));
        session.stopping = true;
        ff.kill('SIGTERM');
      }

      // Garde-fou 3 : durée maximale
      if (MAX_HOURS > 0 && Date.now() - session.startedAt > MAX_HOURS * 3600_000) {
        console.warn(`[Recorder] Maximum duration reached for ${login} (${MAX_HOURS} h).`);
        notify(M('rec_max_hours', { hours: MAX_HOURS, login }));
        session.stopping = true;
        ff.kill('SIGTERM');
      }

      queueSegmentProcessing(session, notify, true);
    }, POLL_INTERVAL_MS);

    ff.on('close', async (code, signal) => {
      clearInterval(poll);
      session.currentFf = null;
      console.log(`[Recorder] [ffmpeg] Finished for ${login} (code=${code}, signal=${signal})`);
      if (signal === 'SIGKILL') {
        console.error('[Recorder] [ffmpeg] Killed by SIGKILL — typical signature of running out of RAM.');
      }
      if (ffStderr.trim()) console.error(`[Recorder] [ffmpeg] stderr : ${ffStderr.slice(-1200)}`);
      await queueSegmentProcessing(session, notify, false);
      resolve(true);
    });

    ff.on('error', (e) => {
      clearInterval(poll);
      session.currentFf = null;
      console.error(`[Recorder] [ffmpeg] Erreur de lancement : ${e.message}`);
      resolve(false);
    });
  });
}

// ─── Notifications Discord ───────────────────────────────────────────────────

// Notifications are passed as localizable tokens (see M() in utils/lang.js) and resolved
// per target server, so each server reads them in its own language.
function notifyGuilds(client, session, message) {
  for (const target of session.notifyTargets) {
    (async () => {
      try {
        const guild = client.guilds.cache.get(target.guildId);
        const ch = guild?.channels.cache.get(target.channelId);
        if (!ch) return;
        const T = await tFor(target.guildId);
        ch.send({ content: resolveMsg(message, T) }).catch(() => {});
      } catch { /* a notification must never break the recorder */ }
    })();
  }
}

// ─── Cycle de vie d'une session ──────────────────────────────────────────────

/** Nombre de lives actuellement enregistrés (sert à prioriser le record sur les téléchargements). */
export function activeRecordingCount() {
  return sessions.size;
}

export function activeSessionDirs() {
  return new Set([...sessions.values()].map(s => s.localDir).filter(Boolean));
}

async function runSessionLoop(client, session) {
  const notify = msg => notifyGuilds(client, session, msg);

  if (!LOCAL_ENABLED && !B2_ENABLED) {
    console.error('[Recorder] No storage destination configured (RECORD_STORAGE=local or B2 keys).');
    notify(M('rec_no_storage', { login: session.login }));
    sessions.delete(session.login);
    return;
  }

  // Nettoyage/rétention AVANT de commencer, pour démarrer avec de la place.
  const space = checkSpaceBeforeStart(notify, activeSessionDirs());
  if (!space.ok) {
    notify(M('rec_cancelled', { login: session.login, reason: space.reason }));
    sessions.delete(session.login);
    return;
  }

  session.resolveFailures = 0;
  session.startedAt = Date.now();

  const dest = M(LOCAL_ENABLED && B2_ENABLED ? 'rec_dest_both' : LOCAL_ENABLED ? 'rec_dest_local' : 'rec_dest_b2');
  notify(M('rec_started', { login: session.login, dest, path: `${session.login}/${session.label}` }));

  // Twitch met parfois quelques secondes à publier le flux HLS après l'annonce.
  await new Promise(r => setTimeout(r, 5000));

  while (!session.stopping) {
    const started = await recordOnce(session.login, session, notify);
    if (session.stopping) break;
    if (!started) {
      session.resolveFailures += 1;
      if (session.resolveFailures === 5) {
        notify(M('rec_stream_lost', { login: session.login }));
      }
      await new Promise(r => setTimeout(r, 5000));
      continue;
    }
    await new Promise(r => setTimeout(r, 2000));
  }

  // Annulation demandée (/alertes skip-record) : on supprime TOUT (fichier local, dossier de travail, segments B2), sans rien finaliser
  if (session.cancelled) {
    try { await session.segmentQueue; } catch {}
    const res = { label: session.label, hadFootage: false, localDeleted: false, b2Deleted: 0, b2Failed: 0, b2Error: null };
    try { res.hadFootage = (session.bytesWritten || 0) > 0 || (session.b2Uploaded || 0) > 0; } catch {}
    try { fs.rmSync(session.workDir, { recursive: true, force: true }); } catch {}
    if (session.localDir) {
      try { fs.rmSync(session.localDir, { recursive: true, force: true }); res.localDeleted = true; } catch {}
      try { fs.rmdirSync(path.dirname(session.localDir)); } catch {}   // supprime le dossier du streamer seulement s'il est vide
    }
    if (B2_ENABLED) {
      const r = await deleteB2Prefix(`TwitchVODs/${session.login}/${session.label}/`);
      res.b2Deleted = r.deleted; res.b2Failed = r.failed; res.b2Error = r.error;
    }
    session.cancelResult = res;
    sessions.delete(session.login);
    console.log(`[Recorder] Enregistrement de ${session.login} (${session.label}) annulé et supprimé.`);
    return;
  }

  // Finalisation
  let finalPath = null;
  if (LOCAL_ENABLED) {
    finalPath = await finalizeLocalSession(session.localFile);
    if (!finalPath) {
      try { fs.rmSync(session.localDir, { recursive: true, force: true }); } catch {}
    }
  }
  try { fs.rmSync(session.workDir, { recursive: true, force: true }); } catch {}

  const gotSomething = !!finalPath || (session.b2Uploaded || 0) > 0;
  if (gotSomething) {
    const parts = [];
    if (finalPath) {
      let size = 0;
      try { size = fs.statSync(finalPath).size; } catch {}
      parts.push(M('rec_part_server', { path: path.relative(VOD_DIR, finalPath), size: humanBytes(size) }));
    }
    if (session.b2Uploaded) parts.push(M('rec_part_b2', { path: `TwitchVODs/${session.login}/${session.label}/`, n: session.b2Uploaded }));
    notify(M('rec_done', { login: session.login, parts: parts.join('\n') }));
  } else {
    notify(M('rec_nothing', { login: session.login }));
  }

  sessions.delete(session.login);

  // Rétention post-session : on repasse sous les plafonds tout de suite.
  try { enforceRetention(notify, activeSessionDirs()); } catch {}
}

/**
 * Démarre l'enregistrement d'un live. Si le streamer est déjà enregistré
 * (suivi depuis un autre serveur Discord), on ajoute simplement cette cible
 * à la liste des notifications — jamais deux ffmpeg pour le même flux.
 */
export function startRecording(client, alert, streamId = '') {
  const login = alert.twitchLogin;
  if (streamId && skipped.get(login) === streamId) return;   // « ne pas enregistrer ce live »
  const existing = sessions.get(login);

  if (existing) {
    if (!existing.notifyTargets.some(t => t.guildId === alert.guildId)) {
      existing.notifyTargets.push({ guildId: alert.guildId, channelId: alert.channelId });
    }
    return;
  }

  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'Europe/Paris' }));
  const label = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
    + `_${String(now.getHours()).padStart(2, '0')}h${String(now.getMinutes()).padStart(2, '0')}`;

  const workDir = path.join(WORK_DIR, `${login}_${label}_tmp`);
  fs.mkdirSync(workDir, { recursive: true });

  let localDir = null;
  let localFile = null;
  if (LOCAL_ENABLED) {
    localDir = localSessionDir(login, label);
    localFile = path.join(localDir, `${login}_${label}.ts`);
  }

  const session = {
    login,
    label,
    workDir,
    localDir,
    localFile,
    stopping: false,
    currentFf: null,
    chunkCounter: 0,
    bytesWritten: 0,
    b2Uploaded: 0,
    startedAt: Date.now(),
    notifyTargets: [{ guildId: alert.guildId, channelId: alert.channelId }],
  };
  session.finished = new Promise(resolve => { session.finish = resolve; });
  sessions.set(login, session);

  runSessionLoop(client, session).catch(e => {
    console.error(`[Recorder] Erreur de session pour ${login} :`, e);
    sessions.delete(login);
  }).finally(() => session.finish(session.cancelResult ?? null));
}

// login → id du live à ne PAS enregistrer (en mémoire ; la base garde aussi l'information, voir TwitchAlert.recordSkipStreamId)
const skipped = new Map();

/**
 * « Ne pas enregistrer CE live » : annule l'enregistrement en cours et supprime tout (fichier local, dossier de travail, segments B2),
 * puis empêche tout nouvel enregistrement tant que ce live (même id Twitch) n'est pas terminé. Le live suivant est enregistré normalement.
 * Retourne null s'il n'y avait pas d'enregistrement en cours, sinon un résumé de ce qui a été supprimé.
 */
export function skipRecording(login, streamId) {
  if (streamId) {
    skipped.set(login, streamId);
    if (skipped.size > 200) skipped.delete(skipped.keys().next().value);
  }
  const session = sessions.get(login);
  if (!session) return Promise.resolve(null);
  session.cancelled = true;
  session.stopping = true;
  if (session.currentFf) session.currentFf.kill('SIGTERM');
  return session.finished;
}

/** Arrêt propre de l'enregistrement en cours pour ce streamer. */
export function stopRecording(login) {
  const session = sessions.get(login);
  if (!session) return;
  session.stopping = true;
  if (session.currentFf) session.currentFf.kill('SIGTERM');
}

export function isRecording(login) {
  return sessions.has(login);
}

export function activeRecordings() {
  return [...sessions.values()].map(s => ({
    login: s.login,
    label: s.label,
    since: s.startedAt,
    bytes: s.bytesWritten,
  }));
}

/**
 * À appeler une fois au démarrage. Si le process a redémarré en plein
 * enregistrement, des segments non traités peuvent traîner dans le dossier de
 * travail : on les recolle au fichier de session correspondant (il existe
 * toujours, en .ts), puis on nettoie. Le disque ne se remplit jamais en
 * silence.
 */
export async function cleanupOrphanedRecordings() {
  ensureDirs();

  let leftovers;
  try {
    leftovers = fs.readdirSync(WORK_DIR).filter(d => d.endsWith('_tmp'));
  } catch {
    return;
  }

  for (const dirName of leftovers) {
    const fullDir = path.join(WORK_DIR, dirName);
    try {
      const m = dirName.match(/^(.+)_(\d{8}_\d{2}h\d{2})_tmp$/);
      const files = fs.readdirSync(fullDir).filter(f => f.endsWith('.ts')).sort();

      if (m && LOCAL_ENABLED && files.length) {
        const [, login, label] = m;
        const dir = localSessionDir(login, label);
        const target = path.join(dir, `${login}_${label}.ts`);
        for (const f of files) {
          const full = path.join(fullDir, f);
          try {
            if (fs.statSync(full).size > 100_000) appendChunkLocally(target, full);
          } catch {}
        }
        console.log(`[Recorder] ${files.length} orphan segment(s) recovered for ${login}/${label}.`);
        await finalizeLocalSession(target);
      }
    } catch (e) {
      console.error(`[Recorder] Recovery of ${dirName} failed: ${e.message}`);
    } finally {
      fs.rmSync(fullDir, { recursive: true, force: true });
    }
  }

  // Passe de rétention au démarrage : on repart toujours sous les plafonds.
  try {
    enforceRetention(() => {}, activeSessionDirs());
  } catch (e) {
    console.error('[Recorder] Startup retention:', e.message);
  }
}

/**
 * Maintenance périodique (appelée par le scheduler) : rétention + alerte
 * disque. C'est la ceinture de sécurité qui garantit qu'on ne dépasse jamais
 * le quota, même si un live tourne pendant 12 h.
 */
let lowSpaceNotified = false;
export function storageMaintenance(client) {
  const tDefault = (key, vars) => tEN(key, 'EN', vars);
  const notify = (msg) => {
    const id = process.env.RECORD_ALERT_CHANNEL_ID;
    if (id) {
      const ch = client.channels.cache.get(id);
      if (ch) ch.send({ content: resolveMsg(msg, tDefault) }).catch(() => {});
    }
    for (const session of sessions.values()) notifyGuilds(client, session, msg);
  };

  const r = enforceRetention(notify, activeSessionDirs());

  const free = freeSpaceBytes();
  if (free < 5 * 1024 ** 3) {
    if (!lowSpaceNotified) {
      notify(M('rec_low_space', { free: humanBytes(free) }));
      lowSpaceNotified = true;
    }
  } else {
    lowSpaceNotified = false;
  }

  return r;
}
