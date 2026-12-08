// src/handlers/vodDownloader.js
// ─────────────────────────────────────────────────────────────────────────────
// Téléchargement de VOD Twitch à la demande (/alertes download), à ne pas
// confondre avec l'enregistrement automatique d'un live (recorder.js). Les
// deux systèmes sont volontairement séparés :
//
//   - recorder.js       capture un live EN COURS, écrit dans vods/record/
//   - vodDownloader.js  télécharge une VOD DÉJÀ PUBLIÉE, écrit dans vods/download/
//
// Stratégie de téléchargement, dans l'ordre :
//   1. yt-dlp (rapide, gère nativement le mp4 + faststart)
//   2. streamlink, uniquement si un TWITCH_AUTH_TOKEN est configuré (VOD
//      réservée aux abonnés que yt-dlp seul seul ne peut pas lire) — le flux
//      obtenu est ensuite remuxé en mp4 propre.
//
// Le cookie d'authentification n'est PAS stocké sous forme de cookies.txt en
// permanence sur le disque : il vit uniquement dans .env (TWITCH_AUTH_TOKEN),
// et un cookies.txt minimal est régénéré à la volée dans le dossier de
// travail le temps du téléchargement, puis supprimé.
//
// Optimisation ressources (VM 2 vCPU partagée avec le bot et un enregistrement
// live éventuel) :
//   - un seul téléchargement de VOD à la fois (file d'attente en mémoire)
//   - processus lancés avec une priorité CPU abaissée (`nice`)
//   - parallélisme modéré (4 connexions/fragments, pas 16)
// ─────────────────────────────────────────────────────────────────────────────

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { acquire } from './governor.js';
import { activeSessionDirs } from './recorder.js';
import {
  WORK_DIR, downloadFilePath, findExistingDownload,
  ensureDirs, checkSpaceBeforeStart, humanBytes,
  LOCAL_ENABLED, B2_ENABLED, uploadToB2,
} from './storage.js';
import { M } from '../utils/lang.js';

const MIN_VALID_SIZE = 500_000; // en dessous, on considère le fichier avorté

// ─── Suivi des téléchargements Twitch (exécutés en parallèle, régulés par governor.js) ───
// Plusieurs VOD peuvent être téléchargées en même temps : c'est le gouverneur
// qui répartit le débit (record de live prioritaire, plus gros fichier favorisé…)
// et qui met en attente les suivants quand tous les créneaux sont pris.
const queuedVodIds = new Set();
let pending = 0;

export function queueLength() {
  return pending;
}

export function isQueuedOrProcessing(vodId) {
  return queuedVodIds.has(vodId);
}

/**
 * Lance un téléchargement. Résout avec le résultat une fois terminé.
 * `onStart(meta)` est appelé juste avant que le téléchargement démarre réellement
 * (utile pour un message Discord "en cours").
 */
export function enqueueDownload(url, { twitchApi, onStart } = {}) {
  const vodId = extractVodId(url);
  if (vodId) queuedVodIds.add(vodId);
  pending++;
  return downloadVod(url, { twitchApi, onStart })
    .catch((e) => ({ ok: false, reason: `Erreur inattendue : ${e.message}` }))
    .finally(() => {
      if (vodId) queuedVodIds.delete(vodId);
      pending--;
    });
}

// ─── Utilitaires ──────────────────────────────────────────────────────────────

export function extractVodId(url) {
  const m = url.match(/videos\/(\d+)/);
  return m ? m[1] : null;
}

function sanitizeFilename(name) {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 180) || 'vod';
}

/** "3h12m5s" (format Helix) → secondes. */
export function parseTwitchDuration(d) {
  if (!d) return 0;
  const m = String(d).match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  if (!m) return 0;
  return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0);
}

/** Taille estimée d'une VOD en 720p (~3 Mb/s ≈ 375 Ko/s) — sert au partage de débit. */
export function estimateVodBytes(meta) {
  const sec = parseTwitchDuration(meta?.duration);
  return sec ? sec * 375_000 : 2 * 1024 ** 3;
}

function hasBinary(bin) {
  return new Promise((resolve) => {
    const p = spawn('which', [bin]);
    p.on('close', code => resolve(code === 0));
    p.on('error', () => resolve(false));
  });
}

/** Cookie temporaire au format Netscape, contenant uniquement auth-token. */
function writeTempCookieFile(authToken) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
  const p = path.join(WORK_DIR, `cookies_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
  const expiry = Math.floor(Date.now() / 1000) + 3600 * 24 * 365; // large, la vraie durée de vie est côté Twitch
  const line = `.twitch.tv\tTRUE\t/\tTRUE\t${expiry}\tauth-token\t${authToken}\n`;
  fs.writeFileSync(p, `# Netscape HTTP Cookie File\n${line}`, { mode: 0o600 });
  return p;
}

/**
 * Détermine quel fichier de cookies utiliser, dans l'ordre de préférence :
 *   1. TWITCH_COOKIES_FILE — ton propre cookies.txt complet (export navigateur
 *      ou yt-dlp), utilisé tel quel, jamais supprimé (c'est ton fichier).
 *   2. TWITCH_AUTH_TOKEN — un seul cookie, régénéré dans un fichier
 *      temporaire à chaque téléchargement puis supprimé après usage.
 *   3. Aucun des deux configuré → pas d'authentification (VOD publiques
 *      uniquement).
 */
function resolveCookieFile() {
  const configured = process.env.TWITCH_COOKIES_FILE;
  if (configured) {
    if (fs.existsSync(configured)) return { path: configured, temporary: false };
    console.warn(`[VodDownloader] TWITCH_COOKIES_FILE is set (${configured}) but the file was not found.`);
  }
  const token = process.env.TWITCH_AUTH_TOKEN;
  if (token) return { path: writeTempCookieFile(token), temporary: true };
  return { path: null, temporary: false };
}

/**
 * Extrait la valeur du cookie auth-token depuis un fichier au format
 * Netscape, quelle que soit sa taille ou son nombre de lignes/commentaires.
 * C'est ce dont streamlink a besoin pour son en-tête d'authentification —
 * il ne sait pas lire un cookies.txt complet comme le fait yt-dlp.
 */
function extractAuthTokenFromFile(cookiesPath) {
  let content;
  try {
    content = fs.readFileSync(cookiesPath, 'utf-8');
  } catch {
    return null;
  }
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const [domain, , , , , name, value] = parts;
    if (domain.includes('twitch.tv') && name === 'auth-token') return value;
  }
  return null;
}

function fileSize(p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

function sizeOfPrefix(dir, prefix) {
  let total = 0;
  try {
    for (const n of fs.readdirSync(dir)) {
      if (n.startsWith(prefix)) total += fileSize(path.join(dir, n));
    }
  } catch { /* dossier absent */ }
  return total;
}

function cleanupFile(p) {
  if (!p) return;
  try { fs.unlinkSync(p); } catch { /* déjà parti, tant mieux */ }
}

/** Titre / streamer via l'API Helix officielle déjà configurée dans le bot. */
async function fetchVodMetadata(vodId, twitchApi) {
  if (!twitchApi) return null;
  try {
    const data = await twitchApi(`videos?id=${vodId}`);
    const video = data.data?.[0];
    if (!video) return null;
    return { title: video.title, uploader: video.user_name, duration: video.duration };
  } catch {
    return null;
  }
}

// ─── Téléchargement via yt-dlp (stratégie principale) ────────────────────────

function runYtDlp({ url, outputPath, cookieFile, useAria2c, slot }) {
  return new Promise((resolve) => {
    const args = [
      '-n', '10', 'yt-dlp', // "nice -n 10" : priorité CPU abaissée
      '--no-part',
      '--newline',
      '-o', outputPath,
      '-f', 'bestvideo[height<=720]+bestaudio/best[height<=720]/best',
      '--merge-output-format', 'mp4',
      '--concurrent-fragments', '4',
      '--http-chunk-size', '10485760',
      '--retries', '10',
      '--fragment-retries', '10',
      '--postprocessor-args', 'merger:-movflags +faststart',
      '--fixup', 'never',
    ];
    if (cookieFile) args.push('--cookies', cookieFile);
    if (useAria2c) {
      args.push(
        '--external-downloader', 'aria2c',
        '--external-downloader-args',
        'aria2c:--min-split-size=1M --max-connection-per-server=4 --split=4 '
        + '--max-concurrent-downloads=1 --file-allocation=none --summary-interval=0 --max-tries=5',
      );
    }
    args.push(url);

    const proc = spawn('nice', args, { detached: true });
    // mesure du débit : tout ce que yt-dlp écrit à côté du fichier final (fragments vidéo/audio, fusion…)
    const prefix = path.basename(outputPath, path.extname(outputPath));
    slot.attach(proc, () => sizeOfPrefix(path.dirname(outputPath), prefix));
    let errOut = '';
    proc.stderr.on('data', d => { errOut = (errOut + d.toString()).slice(-2000); });
    proc.stdout.on('data', () => {}); // on ignore la progression détaillée, juste garder le flux vidé
    proc.on('close', code => resolve({ ok: code === 0, errOut }));
    proc.on('error', e => resolve({ ok: false, errOut: e.message }));
  });
}

// ─── Repli streamlink (VOD réservée aux abonnés) ─────────────────────────────

function runStreamlink({ url, outputPath, authToken, slot }) {
  return new Promise((resolve) => {
    const args = [
      '-n', '10', 'streamlink',
      `--twitch-api-header=Authorization=OAuth ${authToken}`,
      '--twitch-disable-ads',
      url,
      '720p,best',
      '-o', outputPath,
    ];
    const proc = spawn('nice', args, { detached: true });
    slot.attach(proc, () => fileSize(outputPath));
    let errOut = '';
    proc.stderr.on('data', d => { errOut = (errOut + d.toString()).slice(-2000); });
    proc.on('close', code => resolve({ ok: code === 0, errOut }));
    proc.on('error', e => resolve({ ok: false, errOut: e.message }));
  });
}

/** Remux .ts -> .mp4 avec le bitstream filter nécessaire pour l'AAC issu de streamlink. */
function remuxTsToMp4(tsPath, mp4Path, slot) {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', tsPath,
      '-c', 'copy',
      '-bsf:a', 'aac_adtstoasc',
      '-movflags', '+faststart',
      mp4Path,
    ];
    const ff = spawn('nice', ['-n', '10', 'ffmpeg', ...args], { detached: true });
    slot.attach(ff, () => fileSize(mp4Path));
    ff.on('close', code => {
      let size = 0;
      try { size = fs.statSync(mp4Path).size; } catch {}
      resolve(code === 0 && size > MIN_VALID_SIZE);
    });
    ff.on('error', () => resolve(false));
  });
}

// ─── Point d'entrée ───────────────────────────────────────────────────────────

/**
 * Télécharge une VOD Twitch et la place dans vods/download/.
 * @returns {{ok: boolean, path?: string, size?: number, meta?: object, reason?: string}}
 */
async function downloadVod(url, { twitchApi, onStart } = {}) {
  const vodId = extractVodId(url);
  if (!vodId) return { ok: false, reason: M('vod_badlink') };

  const existing = findExistingDownload(vodId);
  if (existing) {
    return {
      ok: false,
      reason: M('vod_dup', { name: existing.name, size: humanBytes(existing.size) }),
    };
  }

  if (!LOCAL_ENABLED) {
    return { ok: false, reason: M('vod_nostorage') };
  }

  ensureDirs();
  const space = checkSpaceBeforeStart(() => {}, activeSessionDirs());
  if (!space.ok) {
    return { ok: false, reason: M('vod_cancelled_space', { reason: space.reason }) };
  }

  const meta = await fetchVodMetadata(vodId, twitchApi);
  const filename = sanitizeFilename(`${meta?.uploader ?? 'twitch'} - ${meta?.title ?? `vod_${vodId}`} [${vodId}].mp4`);
  const finalPath = downloadFilePath(filename);

  // Créneau de téléchargement : le gouverneur décide quand démarrer et à quelle vitesse
  // (un record de live en cours reste prioritaire sur tout téléchargement).
  const pendingSlot = acquire({
    kind: 'twitch-vod', level: 2, estBytes: estimateVodBytes(meta),
    label: `Twitch · ${meta?.title ?? vodId}`,
  });
  const slot = await pendingSlot.promise;
  if (!slot) return { ok: false, reason: M('vod_cancelled') };

  try {
    return await runVodDownload({ url, vodId, meta, finalPath, onStart, slot });
  } finally {
    slot.release();
  }
}

async function runVodDownload({ url, vodId, meta, finalPath, onStart, slot }) {
  if (typeof onStart === 'function') {
    try { onStart(meta); } catch {}
  }

  const cookieInfo = resolveCookieFile();
  const cookieFile = cookieInfo.path;
  const useAria2c = await hasBinary('aria2c');

  let result = null;

  // 1. yt-dlp
  const ytResult = await runYtDlp({ url, outputPath: finalPath, cookieFile, useAria2c, slot });
  let finalSize = 0;
  try { finalSize = fs.statSync(finalPath).size; } catch {}

  if (ytResult.ok && finalSize > MIN_VALID_SIZE) {
    result = { ok: true, path: finalPath, size: finalSize, meta };
  } else {
    // nettoie une éventuelle sortie partielle avant de tenter le repli
    if (finalSize > 0 && finalSize <= MIN_VALID_SIZE) { try { fs.unlinkSync(finalPath); } catch {} }
    console.warn(`[VodDownloader] yt-dlp failed for ${vodId}: ${ytResult.errOut?.slice(-500)}`);

    // 2. Repli streamlink, seulement si on peut extraire un token du cookie
    // dont on dispose (fichier complet ou fichier temporaire à un seul cookie)
    const authToken = cookieFile ? extractAuthTokenFromFile(cookieFile) : null;
    if (authToken) {
      const tempTs = path.join(WORK_DIR, `vod_${vodId}_${Date.now()}.ts`);
      const slResult = await runStreamlink({ url, outputPath: tempTs, authToken, slot });
      let tsSize = 0;
      try { tsSize = fs.statSync(tempTs).size; } catch {}

      if (slResult.ok && tsSize > MIN_VALID_SIZE) {
        const remuxed = await remuxTsToMp4(tempTs, finalPath, slot);
        cleanupFile(tempTs);
        if (remuxed) {
          try { finalSize = fs.statSync(finalPath).size; } catch { finalSize = tsSize; }
          result = { ok: true, path: finalPath, size: finalSize, meta };
        } else {
          result = { ok: false, reason: M('vod_remux_fail') };
        }
      } else {
        cleanupFile(tempTs);
        console.warn(`[VodDownloader] streamlink failed for ${vodId}: ${slResult.errOut?.slice(-500)}`);
        result = { ok: false, reason: M('vod_fail_both') };
      }
    } else {
      result = {
        ok: false,
        reason: M('vod_fail'),
      };
    }
  }

  // On ne supprime QUE le fichier temporaire qu'on a nous-même généré à
  // partir de TWITCH_AUTH_TOKEN. Le cookies.txt fourni par l'utilisateur
  // (TWITCH_COOKIES_FILE) n'est jamais touché.
  if (cookieInfo.temporary) cleanupFile(cookieFile);

  if (result.ok && B2_ENABLED) {
    uploadToB2(result.path, `TwitchVODs-download/${path.basename(result.path)}`, () => {}).catch(() => {});
  }

  return result;
}
