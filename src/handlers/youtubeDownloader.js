// src/handlers/youtubeDownloader.js
// ─────────────────────────────────────────────────────────────────────────────
// Téléchargement YouTube à la demande (/youtube download). Pas d'enregistrement
// de live en direct : on ne télécharge que du contenu DÉJÀ publié (vidéo,
// short, live terminé, playlist, chaîne, miniature).
//
// Dossier d'arrivée : vods/youtube/  (les playlists ont leur sous-dossier).
// Comme vods/download/, il n'est JAMAIS vidé automatiquement, mais il compte
// dans le quota (RECORD_LOCAL_MAX_GB) et dans le plancher d'espace libre.
//
// Principes d'optimisation / de sécurité :
//   • ressources arbitrées par governor.js, partagé avec /alertes download :
//     record Twitch toujours prioritaire, partage selon la taille des fichiers,
//     niveaux de priorité YouTube (1 playlist · 2 vidéo · 3 short · 4 miniature)
//   • chaque fichier est téléchargé dans un dossier temporaire (.tmp-youtube),
//     puis déplacé seulement une fois COMPLET → jamais de fichier à moitié fini
//     dans vods/youtube/, et nettoyage garanti en cas d'échec/annulation
//   • budget disque recalculé avant chaque fichier : --max-filesize + surveillance
//     de la taille réelle pendant le téléchargement (coupe net si dépassement)
//   • lives EN COURS refusés (--match-filters !is_live) : sinon yt-dlp
//     enregistrerait le direct sans jamais s'arrêter
//   • playlists traitées vidéo par vidéo (quota revérifié à chaque fois, une
//     vidéo en échec ne bloque pas les autres, pause entre deux vidéos)
// ─────────────────────────────────────────────────────────────────────────────

import { M, resolveMsg } from '../utils/lang.js';
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { acquire, killGroup, reservedBytesExcept, governorSnapshot } from './governor.js';
import { activeSessionDirs } from './recorder.js';
import { asusEnabled, asusStatus, asusUsableCached } from './remoteStorage.js';
import { downloadMedia } from './mediaJobs.js';
import {
  YOUTUBE_DIR, YOUTUBE_TMP_DIR, LOCAL_ENABLED,
  ensureDirs, checkSpaceBeforeStart, downloadBudgetBytes,
  findExistingYoutube, humanBytes,
} from './storage.js';

// ─── Choix proposés à l'utilisateur ──────────────────────────────────────────

export const VIDEO_FORMATS = ['mp4', 'mkv', 'webm'];
export const AUDIO_FORMATS = ['mp3', 'm4a', 'opus', 'flac', 'wav', 'aac'];
export const IMAGE_FORMATS = ['jpg', 'png', 'webp'];
export const QUALITIES = ['best', '2160', '1440', '1080', '720', '480', '360', '240'];
export const DEFAULT_QUALITY = '1080';
export const TYPES = ['auto', 'video', 'short', 'live', 'playlist', 'thumbnail'];

// ─── Localizable messages ────────────────────────────────────────────────────
// Handlers return reasons as tokens (key + JSON vars) inside plain strings, so they can
// be concatenated freely; the command resolves them in the server language with resolveMsg().
export { M, resolveMsg };

const MIN_BUDGET_BYTES = 150 * 1024 * 1024; // en dessous : on considère le stockage plein
const KEEP_EXT = new Set([...VIDEO_FORMATS, ...AUDIO_FORMATS, ...IMAGE_FORMATS, 'srt', 'vtt', 'ogg', 'jpeg']);

const envNum = (key, def) => {
  const v = parseFloat(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : def;
};

export const limits = () => ({
  // Plus de plafond « artificiel » : par défaut la seule limite est l'espace réellement disponible (quota + disque).
  // YOUTUBE_MAX_FILESIZE_GB=N pour en remettre un (0 ou absent = aucune limite).
  maxFileBytes: envNum('YOUTUBE_MAX_FILESIZE_GB', 0) > 0 ? envNum('YOUTUBE_MAX_FILESIZE_GB', 0) * 1024 ** 3 : Infinity,
  maxDurationSec: envNum('YOUTUBE_MAX_DURATION_HOURS', 12) * 3600,
  playlistMaxItems: Math.floor(envNum('YOUTUBE_PLAYLIST_MAX_ITEMS', 100)),
  itemTimeoutMs: envNum('YOUTUBE_ITEM_TIMEOUT_MIN', 240) * 60_000,
  playlistSleepMs: envNum('YOUTUBE_PLAYLIST_SLEEP_SEC', 3) * 1000,
  subLangs: (process.env.YOUTUBE_SUB_LANGS || 'fr,en').trim(),
});

// ─── Analyse d'un lien YouTube (pur, sans réseau) ────────────────────────────

const YT_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtu.be', 'www.youtu.be', 'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);
const ID_RE = /^[\w-]{11}$/;
const LIST_RE = /^[\w-]{10,}$/;
const CHANNEL_TABS = { videos: 'videos', shorts: 'shorts', streams: 'streams', live: 'streams' };

/**
 * @returns {{ok:true, kind:'video'|'short'|'live'|'playlist'|'channel', id?:string,
 *            listId?:string, channelBase?:string, channelTab?:string|null}
 *          | {ok:false, reason:string}}
 */
export function parseYoutubeUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, reason: M('yt_no_link') };

  let u;
  try { u = new URL(text); } catch {
    try { u = new URL(`https://${text}`); } catch { return { ok: false, reason: M('yt_invalid_link') }; }
  }
  if (!['http:', 'https:'].includes(u.protocol)) return { ok: false, reason: M('yt_invalid_link') };

  const host = u.hostname.toLowerCase();
  if (!YT_HOSTS.has(host)) return { ok: false, reason: M('yt_not_youtube') };

  const segs = u.pathname.split('/').filter(Boolean);
  const v = u.searchParams.get('v');
  const rawList = u.searchParams.get('list');
  const listId = rawList && LIST_RE.test(rawList) ? rawList : null;

  if (listId && listId.startsWith('RD')) {
    return { ok: false, reason: M('yt_mix_unsupported') };
  }

  // youtu.be/<id>
  if (host.endsWith('youtu.be')) {
    if (ID_RE.test(segs[0] ?? '')) return { ok: true, kind: 'video', id: segs[0], listId };
  } else if (segs[0] === 'shorts' && ID_RE.test(segs[1] ?? '')) {
    return { ok: true, kind: 'short', id: segs[1], listId: null };
  } else if (segs[0] === 'live' && ID_RE.test(segs[1] ?? '')) {
    return { ok: true, kind: 'live', id: segs[1], listId: null };
  } else if (segs[0] === 'embed' && ID_RE.test(segs[1] ?? '')) {
    return { ok: true, kind: 'video', id: segs[1], listId: null };
  } else if (segs[0] === 'watch' && ID_RE.test(v ?? '')) {
    return { ok: true, kind: 'video', id: v, listId };
  } else if (segs[0] === 'playlist' && listId) {
    return { ok: true, kind: 'playlist', listId };
  } else if (segs[0]?.startsWith('@')) {
    return channelResult(segs[0], segs[1]);
  } else if (['channel', 'c', 'user'].includes(segs[0]) && segs[1]) {
    return channelResult(`${segs[0]}/${segs[1]}`, segs[2]);
  }

  return { ok: false, reason: M('yt_unrecognized') };
}

function channelResult(base, tabSeg) {
  return { ok: true, kind: 'channel', channelBase: base, channelTab: CHANNEL_TABS[tabSeg] ?? null };
}

// ─── Plan de téléchargement (pur) ────────────────────────────────────────────

/**
 * Transforme (lien, type, format, qualité) en un plan précis et cohérent,
 * ou renvoie une erreur lisible quand les choix se contredisent.
 */
export function planDownload({ parsed, type = 'auto', format = null, quality = null }) {
  if (!parsed?.ok) return { ok: false, reason: parsed?.reason ?? M('yt_invalid_link') };
  if (!TYPES.includes(type)) return { ok: false, reason: M('yt_unknown_type', { type }) };

  const fmt = format ? String(format).toLowerCase() : null;
  if (fmt && ![...VIDEO_FORMATS, ...AUDIO_FORMATS, ...IMAGE_FORMATS].includes(fmt)) {
    return { ok: false, reason: M('yt_unknown_format', { format }) };
  }
  if (quality && !QUALITIES.includes(String(quality))) {
    return { ok: false, reason: M('yt_unknown_quality', { quality }) };
  }

  // Mode de sortie : miniature / audio / vidéo
  let mode; let ext;
  if (type === 'thumbnail' || (fmt && IMAGE_FORMATS.includes(fmt))) {
    mode = 'thumbnail';
    ext = fmt && IMAGE_FORMATS.includes(fmt) ? fmt : 'jpg';
    if (fmt && !IMAGE_FORMATS.includes(fmt)) {
      return { ok: false, reason: M('yt_thumb_format', { fmt }) };
    }
  } else if (fmt && AUDIO_FORMATS.includes(fmt)) {
    mode = 'audio'; ext = fmt;
  } else {
    mode = 'video'; ext = fmt ?? 'mp4';
  }
  const q = String(quality ?? DEFAULT_QUALITY);
  const tag = mode === 'video' ? (q === 'best' ? '(best)' : `(${q}p)`)
    : mode === 'thumbnail' ? '(miniature)' : '';

  // Portée : une seule vidéo ou toute une liste
  let scope; let url; let channelTab = null; let listId = null; let id = null;

  if (parsed.kind === 'channel') {
    scope = 'playlist';
    channelTab = parsed.channelTab
      ?? (type === 'short' ? 'shorts' : type === 'live' ? 'streams' : 'videos');
    url = `https://www.youtube.com/${parsed.channelBase}/${channelTab}`;
  } else if (parsed.kind === 'playlist') {
    if (['video', 'short', 'live'].includes(type)) {
      return { ok: false, reason: M('yt_is_playlist', { type }) };
    }
    scope = 'playlist'; listId = parsed.listId;
    url = `https://www.youtube.com/playlist?list=${listId}`;
  } else {
    // vidéo / short / live
    if (type === 'playlist') {
      if (!parsed.listId) {
        return { ok: false, reason: M('yt_no_playlist') };
      }
      scope = 'playlist'; listId = parsed.listId;
      url = `https://www.youtube.com/playlist?list=${listId}`;
    } else {
      scope = 'single'; id = parsed.id;
      url = `https://www.youtube.com/watch?v=${id}`;
    }
  }

  return {
    ok: true, scope, mode, ext, quality: q, tag, url, id, listId, channelTab,
    type, sourceKind: parsed.kind,
  };
}

// ─── Utilitaires ──────────────────────────────────────────────────────────────

export function sanitizeName(s, max = 120) {
  const clean = String(s ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim()
    .slice(0, max);
  return clean || 'sans-titre';
}

const escTemplate = (s) => String(s).replace(/%/g, '%%');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function resolveCookieFile() {
  const configured = process.env.YOUTUBE_COOKIES_FILE;
  if (!configured) return null;
  if (fs.existsSync(configured)) return configured;
  console.warn(`[YouTube] YOUTUBE_COOKIES_FILE is set (${configured}) but the file was not found.`);
  return null;
}

let cachedYtFlags = null;
/** Détecte ce que supporte le yt-dlp installé (runtime JS, etc.) une seule fois. */
function ytDlpFlags() {
  if (cachedYtFlags) return Promise.resolve(cachedYtFlags);
  return new Promise((resolve) => {
    const p = spawn('yt-dlp', ['--help']);
    let out = '';
    p.stdout.on('data', d => { out += d.toString(); });
    p.on('error', () => resolve({ installed: false, jsRuntimes: false }));
    p.on('close', (code) => {
      cachedYtFlags = { installed: code === 0 || out.length > 0, jsRuntimes: out.includes('--js-runtimes') };
      resolve(cachedYtFlags);
    });
  });
}

/** Options communes à toutes les invocations : runtime JS (défi YouTube), cookies. */
async function commonArgs({ cookieFile }) {
  const flags = await ytDlpFlags();
  const args = ['--ignore-config', '--no-colors'];
  // YouTube impose de résoudre un petit défi JavaScript : on réutilise le
  // Node.js qui fait déjà tourner le bot (aucune installation en plus).
  if (flags.jsRuntimes) args.push('--js-runtimes', `node:${process.execPath}`);
  if (process.env.YOUTUBE_REMOTE_COMPONENTS === 'true' && flags.jsRuntimes) {
    args.push('--remote-components', 'ejs:github');
  }
  if (cookieFile) args.push('--cookies', cookieFile);
  return args;
}

function dirSize(dir) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    try {
      if (e.isDirectory()) total += dirSize(full);
      else total += fs.statSync(full).size;
    } catch { /* fichier disparu */ }
  }
  return total;
}

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* tant pis */ } }

/** Traduit la sortie d'erreur de yt-dlp en une consigne claire. */
export function explainError(errOut = '') {
  const t = String(errOut);
  if (/confirm you.?re not a bot|Sign in to confirm|cookies.*(invalid|expired)|HTTP Error 403.*bot/i.test(t)) {
    return { code: 'auth', message: M('yt_err_bot') };
  }
  if (/age|inappropriate for some users/i.test(t) && /sign in|confirm/i.test(t)) {
    return { code: 'auth', message: M('yt_err_age') };
  }
  if (/members.only|Join this channel|membership/i.test(t)) {
    return { code: 'unavailable', message: M('yt_err_members') };
  }
  if (/Private video|This video is private/i.test(t)) return { code: 'unavailable', message: M('yt_err_private') };
  if (/Video unavailable|has been removed|no longer available|account.*terminated|copyright|blocked it in your country|not available in your country/i.test(t)) {
    return { code: 'unavailable', message: M('yt_err_unavailable') };
  }
  if (/will begin in|Premieres in|is upcoming|live event will begin/i.test(t)) {
    return { code: 'live', message: M('yt_err_not_started') };
  }
  if (/HTTP Error 429|Too Many Requests/i.test(t)) {
    return { code: 'ratelimit', message: M('yt_err_ratelimit') };
  }
  if (/n challenge|JavaScript runtime|js[_ ]?runtime|nsig/i.test(t)) {
    return { code: 'tools', message: M('yt_err_ytdlp_old') };
  }
  if (/ffmpeg.*not found|ffprobe.*not found|ffmpeg is not installed/i.test(t)) {
    return { code: 'tools', message: M('yt_err_ffmpeg') };
  }
  if (/File is larger than max-filesize/i.test(t)) {
    return { code: 'toobig', message: M('yt_err_toobig') };
  }
  if (/No space left/i.test(t)) return { code: 'nospace', message: M('yt_err_disk_full') };
  if (/Requested format is not available/i.test(t)) {
    return { code: 'format', message: M('yt_err_format') };
  }
  return { code: 'other', message: M('yt_err_other') };
}

// ─── Métadonnées (probe) ─────────────────────────────────────────────────────

function runCapture(args, timeoutMs = 90_000) {
  return new Promise((resolve) => {
    const proc = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = ''; let err = ''; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killGroup(proc, 'SIGKILL'); }, timeoutMs);
    proc.stdout.on('data', d => { if (out.length < 30_000_000) out += d.toString(); });
    proc.stderr.on('data', d => { err = (err + d.toString()).slice(-4000); });
    proc.on('error', e => { clearTimeout(timer); resolve({ code: -1, out, err: e.message, timedOut }); });
    proc.on('close', code => { clearTimeout(timer); resolve({ code, out, err, timedOut }); });
  });
}

const resOf = (f) => Math.min(f.width || Infinity, f.height || Infinity);

function liteFormats(formats = []) {
  return formats
    .filter(f => f.vcodec !== 'none' || f.acodec !== 'none')
    .map(f => ({
      hasVideo: f.vcodec && f.vcodec !== 'none',
      hasAudio: f.acodec && f.acodec !== 'none',
      res: Number.isFinite(resOf(f)) ? resOf(f) : (f.height || 0),
      size: f.filesize || f.filesize_approx || 0,
      tbr: f.tbr || 0,
      abr: f.abr || 0,
    }));
}

/**
 * Interroge YouTube sans rien télécharger.
 * @returns {Promise<{ok:true, info:object} | {ok:false, reason:string, code?:string}>}
 */
export async function probeUrl(plan, { limit = null, start = 1 } = {}) {
  const flags = await ytDlpFlags();
  if (!flags.installed) return { ok: false, code: 'tools', reason: M('yt_no_ytdlp') };

  const cookieFile = resolveCookieFile();
  const args = [...await commonArgs({ cookieFile }), '--dump-single-json', '--skip-download', '--no-warnings'];
  if (plan.scope === 'single') {
    args.push('--no-playlist');
  } else {
    const cap = limits().playlistMaxItems;
    const end = Math.min(limit ?? cap, cap) + (start - 1);
    args.push('--flat-playlist', '--playlist-start', String(start), '--playlist-end', String(end));
  }
  args.push(plan.url);

  const r = await runCapture(args);
  if (r.timedOut) return { ok: false, code: 'timeout', reason: M('yt_probe_timeout') };
  if (r.code !== 0 || !r.out.trim()) {
    const ex = explainError(r.err);
    const tail = ex.code === 'other' ? `\n\`\`\`${r.err.trim().split('\n').slice(-3).join('\n').slice(-500)}\`\`\`` : '';
    return { ok: false, code: ex.code, reason: ex.message + tail };
  }

  let j;
  try { j = JSON.parse(r.out); } catch { return { ok: false, code: 'other', reason: M('yt_unreadable') }; }

  if (plan.scope === 'single') {
    const info = {
      kind: 'single',
      id: j.id,
      title: j.title ?? j.id,
      channel: j.channel ?? j.uploader ?? 'YouTube',
      duration: j.duration ?? 0,
      liveStatus: j.live_status ?? (j.is_live ? 'is_live' : 'not_live'),
      uploadDate: j.upload_date ?? null,
      views: j.view_count ?? null,
      thumbnail: j.thumbnail ?? null,
      formatsLite: liteFormats(j.formats),
    };
    info.heights = [...new Set(info.formatsLite.filter(f => f.hasVideo && f.res).map(f => f.res))].sort((a, b) => b - a);
    return { ok: true, info };
  }

  const entries = (j.entries ?? [])
    .filter(e => e && ID_RE.test(e.id ?? ''))
    .filter(e => !/^\[(Private|Deleted) video\]$/i.test(e.title ?? ''))
    .map(e => ({ id: e.id, title: e.title ?? e.id, duration: e.duration ?? 0, liveStatus: e.live_status ?? null }));
  const seen = new Set();
  const unique = entries.filter(e => (seen.has(e.id) ? false : seen.add(e.id)));
  if (!unique.length) return { ok: false, code: 'empty', reason: M('yt_empty_playlist') };

  return {
    ok: true,
    info: {
      kind: 'playlist',
      id: j.id ?? plan.listId ?? 'playlist',
      title: j.title ?? 'Playlist',
      channel: j.channel ?? j.uploader ?? null,
      totalCount: j.playlist_count ?? null,
      start,
      entries: unique,
    },
  };
}

/** Estimation grossière (octets) de la taille d'un téléchargement unique. */
export function estimateBytes(info, plan) {
  if (plan.mode === 'thumbnail') return 1_000_000;
  const f = info.formatsLite ?? [];
  const dur = info.duration || 0;
  const size = (x, rate) => x.size || (rate && dur ? (rate * 1000 / 8) * dur : 0);

  const audio = f.filter(x => x.hasAudio && !x.hasVideo).sort((a, b) => (b.abr || b.tbr) - (a.abr || a.tbr))[0];
  const audioSize = audio ? size(audio, audio.abr || audio.tbr) : 0;
  if (plan.mode === 'audio') return Math.max(audioSize, dur * 16_000);

  const cap = plan.quality === 'best' ? Infinity : Number(plan.quality);
  const vids = f.filter(x => x.hasVideo && !x.hasAudio);
  if (!vids.length) {
    const combined = f.filter(x => x.hasVideo && x.hasAudio).sort((a, b) => b.res - a.res)[0];
    return combined ? size(combined, combined.tbr) : 0;
  }
  const within = vids.filter(x => x.res <= cap);
  const pool = within.length ? within : [vids.sort((a, b) => a.res - b.res)[0]];
  const best = pool.sort((a, b) => (b.res - a.res) || (b.tbr - a.tbr))[0];
  return size(best, best.tbr) + audioSize;
}

/**
 * Vérifie qu'une vidéo unique est téléchargeable (pas un live en cours, durée
 * et taille raisonnables). Renvoie une raison de refus ou null.
 */
export function refuseReason(info, plan) {
  const L = limits();
  if (info.kind === 'single') {
    if (info.liveStatus === 'is_live') return M('yt_refuse_live');
    if (info.liveStatus === 'is_upcoming') return M('yt_refuse_upcoming');
    if (info.liveStatus === 'post_live') return M('yt_refuse_postlive');
    if (info.duration && info.duration > L.maxDurationSec) {
      return M('yt_refuse_long', { h: Math.round(info.duration / 3600), max: Math.round(L.maxDurationSec / 3600) });
    }
    const est = estimateBytes(info, plan);
    const budget = Math.max(downloadBudgetBytes(), asusUsableCached());          // ASUS absorbe ce que la VM ne peut pas
    if (est > 0 && est > Math.min(budget, L.maxFileBytes)) {
      return M(est > L.maxFileBytes ? 'yt_refuse_size_file' : 'yt_refuse_size_space', { est: humanBytes(est), limit: humanBytes(est > L.maxFileBytes ? L.maxFileBytes : budget) });
    }
  }
  return null;
}

// ─── Construction de la commande yt-dlp (pur) ────────────────────────────────

/**
 * @param {object} o
 * @param {object} o.plan         plan issu de planDownload
 * @param {string} o.template     chemin de sortie yt-dlp (déjà échappé)
 * @param {number} o.budgetBytes  --max-filesize
 * @param {boolean} [o.subtitles]
 * @param {boolean} [o.fancy]     options "bonus" (miniature intégrée, remux…) — désactivées au 2e essai
 * @param {boolean} [o.aria2c]
 */
export function buildDownloadArgs({ plan, template, budgetBytes, subtitles = false, fancy = true, aria2c = false, subLangs = 'fr,en' }) {
  const args = [
    '--no-playlist', '--newline', '--windows-filenames', '--trim-filenames', '200',
    '--no-part', '--no-mtime',
    '--retries', '10', '--fragment-retries', '10', '--extractor-retries', '3',
    '--match-filters', '!is_live', // jamais d'enregistrement d'un direct en cours
    '-o', template,
  ];

  if (plan.mode === 'thumbnail') {
    args.push('--skip-download', '--write-thumbnail', '--convert-thumbnails', plan.ext);
    return args;
  }

  args.push('--concurrent-fragments', '4', '--http-chunk-size', '10485760');
  if (budgetBytes > 0) args.push('--max-filesize', String(Math.floor(budgetBytes)));
  if (aria2c) {
    args.push(
      '--external-downloader', 'aria2c',
      '--external-downloader-args',
      'aria2c:--min-split-size=1M --max-connection-per-server=4 --split=4 --max-concurrent-downloads=1 --file-allocation=none --summary-interval=0 --max-tries=5',
    );
  }

  if (plan.mode === 'audio') {
    const pick = !fancy ? 'ba/b'
      : (plan.ext === 'm4a' || plan.ext === 'aac') ? 'ba[ext=m4a]/ba/b'
        : plan.ext === 'opus' ? 'ba[ext=webm]/ba/b' : 'ba/b';
    args.push('-f', pick, '-x', '--audio-format', plan.ext, '--audio-quality', '0', '--embed-metadata');
    // pochette intégrée uniquement là où c'est fiable (mp3 / m4a)
    if (fancy && (plan.ext === 'mp3' || plan.ext === 'm4a')) {
      args.push('--embed-thumbnail', '--convert-thumbnails', 'jpg');
    }
  } else {
    args.push('-f', 'bv*+ba/b');
    if (fancy) {
      const sort = [];
      if (plan.quality !== 'best') sort.push(`res:${plan.quality}`);
      if (plan.ext === 'mp4') sort.push('vcodec:h264', 'acodec:aac'); // lisible partout (Chrome, upload YouTube…)
      if (plan.ext === 'webm') sort.push('vcodec:vp9', 'acodec:opus');
      if (sort.length) args.push('-S', sort.join(','));
      args.push('--remux-video', plan.ext);
    } else if (plan.quality !== 'best') {
      args.push('-S', `res:${plan.quality}`);
    }
    args.push('--merge-output-format', plan.ext);
    if (plan.ext === 'mp4') args.push('--postprocessor-args', 'merger:-movflags +faststart');
  }

  if (subtitles && plan.mode === 'video') {
    args.push('--write-subs', '--write-auto-subs', '--sub-langs', subLangs, '--convert-subs', 'srt', '--sleep-subtitles', '1');
  }
  return args;
}

// ─── Jobs (exécutés en parallèle, régulés par governor.js) ────────────────────

const jobs = new Map(); // id → job (en attente ou en cours)
let jobSeq = 0;

/**
 * Niveau de priorité (1 = plus haut) :
 *   1 vidéos de playlist · 2 vidéos (et lives terminés) · 3 shorts · 4 miniatures
 */
export function levelFor(plan) {
  if (plan.mode === 'thumbnail') return 4;
  if (plan.scope === 'playlist') return 1;
  if (plan.type === 'short' || plan.sourceKind === 'short') return 3;
  return 2;
}

const BYTES_PER_SEC = { best: 2_500_000, 2160: 2_500_000, 1440: 1_200_000, 1080: 600_000, 720: 300_000, 480: 150_000, 360: 90_000, 240: 50_000 };

/** Taille estimée d'un élément de playlist (on ne connaît que sa durée). */
export function estimateItemBytes(entry, plan) {
  if (plan.mode === 'thumbnail') return 1_000_000;
  const dur = entry.duration || 0;
  if (plan.mode === 'audio') return dur ? dur * 16_000 : 50 * 1024 * 1024;
  return dur ? dur * (BYTES_PER_SEC[plan.quality] ?? 600_000) : 200 * 1024 * 1024;
}

export function queueSnapshot() {
  const view = (j) => ({
    id: j.id, userId: j.userId, url: j.plan.url, mode: j.plan.mode, ext: j.plan.ext, scope: j.plan.scope,
    level: j.level, title: j.info?.title ?? j.plan.url, status: j.status, progress: j.progress,
  });
  const all = [...jobs.values()].map(view);
  return {
    running: all.filter(j => j.status === 'running'),
    queued: all.filter(j => j.status === 'queued'),
    gov: governorSnapshot(),
  };
}

export function youtubeQueueLength() {
  return jobs.size;
}

export function isAlreadyQueued(plan) {
  return [...jobs.values()].some(j =>
    j.plan.url === plan.url && j.plan.mode === plan.mode && j.plan.ext === plan.ext && j.plan.quality === plan.quality);
}

/**
 * Lance un téléchargement (immédiatement planifié : c'est le gouverneur qui
 * décide de l'ordre et de la vitesse). `cb` : { onStart, onProgress, onItemDone }.
 * @returns {{job:object, done:Promise<object>}}
 */
export function enqueueYoutube({ plan, info, userId = null, subtitles = false, limit = null, start = 1, cb = {} }) {
  const job = {
    id: ++jobSeq, userId, plan, info, subtitles, limit, start, cb, level: levelFor(plan),
    status: 'queued', cancelled: false, proc: null, progress: null, pending: null,
  };
  const done = new Promise((resolve) => { job.resolve = resolve; });
  if (jobs.size === 0) cleanupIdleTmp();
  jobs.set(job.id, job);

  runJob(job)
    .catch((e) => {
      console.error('[YouTube] erreur inattendue :', e);
      return { ok: false, items: [], files: [], totalSize: 0, reason: M('yt_unexpected', { msg: e.message }) };
    })
    .then((result) => {
      job.status = 'done';
      jobs.delete(job.id);
      if (jobs.size === 0) cleanupIdleTmp();
      job.resolve(result);
    });
  return { job, done };
}

/** Annule un job (ou tout si id === 'all'). Renvoie le nombre de jobs touchés. */
export function cancelJobs(id = 'all') {
  let n = 0;
  for (const j of jobs.values()) {
    if (id !== 'all' && j.id !== id) continue;
    j.cancelled = true;
    j.pending?.cancel(); // en attente d'un créneau : on le retire de la file
    killGroup(j.proc);   // en cours : on arrête yt-dlp
    n++;
  }
  return n;
}

/** Vide les dossiers temporaires orphelins (crash, redémarrage) — uniquement quand aucun job YouTube n'existe. */
export function cleanupIdleTmp() {
  if (jobs.size) return;
  rmrf(YOUTUBE_TMP_DIR);
}

// ─── Exécution d'un job ──────────────────────────────────────────────────────

async function runJob(job) {
  const { plan, info } = job;
  if (!LOCAL_ENABLED) {
    return { ok: false, items: [], files: [], totalSize: 0, reason: M('yt_storage_off') };
  }
  ensureDirs();
  fs.mkdirSync(YOUTUBE_TMP_DIR, { recursive: true });

  const L = limits();
  const hasAria = process.env.YOUTUBE_USE_ARIA2C === 'true' && await hasBinary('aria2c');
  const ctx = { hasAria, cookieFile: resolveCookieFile(), L };

  const results = [];
  let items;
  let destDir = YOUTUBE_DIR;
  let folderName = null;

  if (plan.scope === 'single') {
    items = [{ id: info.id, title: info.title, channel: info.channel, prefix: '', est: estimateBytes(info, plan), url: info.testUrl }];
  } else {
    items = info.entries.map((e, i) => ({
      id: e.id, title: e.title, channel: info.channel, liveStatus: e.liveStatus,
      prefix: `${String(info.start + i).padStart(3, '0')} - `,
      est: estimateItemBytes(e, plan), url: e.testUrl,
    }));
    folderName = `${sanitizeName(info.title, 100)} [${sanitizeName(info.id, 40)}]`;
    destDir = path.join(YOUTUBE_DIR, folderName);
  }

  safeCall(job.cb.onStart, { info, total: items.length, folder: folderName });

  let consecutiveFails = 0;
  let abortReason = null;

  for (let i = 0; i < items.length; i++) {
    if (job.cancelled) break;
    const item = items[i];

    if (item.liveStatus === 'is_live' || item.liveStatus === 'is_upcoming') {
      results.push({ ...item, status: 'skipped', reason: M('yt_skip_live') });
      safeCall(job.cb.onItemDone, { index: i + 1, total: items.length, result: results.at(-1) });
      continue;
    }

    const space = checkSpaceBeforeStart(() => {}, activeSessionDirs());
    if (!space.ok && asusUsableCached() < MIN_BUDGET_BYTES) { abortReason = M('yt_interrupted', { reason: space.reason }); break; }

    // Créneau + débit : c'est le gouverneur qui arbitre (record Twitch > téléchargements,
    // gros fichiers d'abord, niveaux de priorité YouTube…)
    job.pending = acquire({ kind: 'youtube', level: job.level, estBytes: item.est, label: `YouTube · ${item.title ?? item.id}` });
    const slot = await job.pending.promise;
    job.pending = null;
    if (!slot) break; // annulé pendant l'attente
    job.status = 'running';

    let res;
    try {
      res = await downloadItem(job, item, plan, destDir, ctx, { index: i + 1, total: items.length }, slot);
    } finally {
      slot.release();
    }
    results.push(res);
    safeCall(job.cb.onItemDone, { index: i + 1, total: items.length, result: res });

    if (res.status === 'nospace') { abortReason = res.reason; break; }
    if (res.status === 'failed') {
      consecutiveFails++;
      if (['auth', 'ratelimit', 'tools'].includes(res.code) && consecutiveFails >= 2) {
        abortReason = M('yt_stopped', { reason: res.reason }); // inutile d'insister, YouTube bloque
        break;
      }
      if (consecutiveFails >= 5) { abortReason = M('yt_5_fails'); break; }
    } else {
      consecutiveFails = 0;
    }

    if (plan.scope === 'playlist' && i < items.length - 1 && !job.cancelled) await sleep(L.playlistSleepMs);
  }

  const files = results.flatMap(r => r.files ?? []);
  const totalSize = files.reduce((s, f) => s + f.size, 0);
  const okCount = results.filter(r => r.status === 'ok').length;
  const skipped = results.filter(r => r.status === 'skipped').length;
  const failed = results.filter(r => r.status === 'failed' || r.status === 'nospace').length;

  return {
    ok: okCount > 0 || (skipped > 0 && failed === 0 && !job.cancelled && !abortReason),
    cancelled: job.cancelled,
    scope: plan.scope,
    folder: folderName,
    items: results,
    files, totalSize, okCount, skipped, failed,
    total: items.length,
    reason: abortReason ?? (okCount === 0 && !job.cancelled ? (results[0]?.reason ?? M('yt_no_file')) : null),
  };
}

function safeCall(fn, arg) {
  if (typeof fn !== 'function') return;
  try { fn(arg); } catch { /* un callback Discord qui plante ne doit pas casser le téléchargement */ }
}

function hasBinary(bin) {
  return new Promise((resolve) => {
    const p = spawn('which', [bin]);
    p.on('close', code => resolve(code === 0));
    p.on('error', () => resolve(false));
  });
}

/** Télécharge UN fichier (vidéo, audio ou miniature) dans un dossier temporaire puis le range. */
/** Bascule d'un élément vers le serveur ASUS (null si ASUS n'est pas disponible → l'appelant garde son comportement d'origine). */
async function remoteFallback(job, item, plan, ctx, pos) {
  if (!asusEnabled() || job.cancelled) return null;
  const st = await asusStatus(); if (!st.up || st.usable < MIN_BUDGET_BYTES) return null;
  const base = { id: item.id, title: item.title };
  const ctl = new AbortController(); const iv = setInterval(() => { if (job.cancelled) ctl.abort(); }, 1500);
  try {
    const spec = { url: item.url ?? plan.url, mode: plan.mode, quality: plan.quality, format: plan.ext, subtitles: !!job.subtitles, subLangs: ctx.L.subLangs };
    const r = await downloadMedia({ spec, label: item.title ?? item.id, destination: 'asus', estBytes: item.est ?? 0, signal: ctl.signal,
      onProgress: (p) => { job.progress = { percent: p.percent ?? 0, speed: null, eta: p.eta ? String(Math.round(p.eta)) + 's' : null, ...pos, title: item.title }; safeCall(job.cb.onProgress, job.progress); } });
    if (r.ok) { console.log(`[YouTube] ✔ ${item.id} → ASUS (${r.files.map(f => f.name).join(', ')})`); return { ...base, status: 'ok', remote: true, files: r.files.map(f => ({ ...f, ext: path.extname(f.name).slice(1).toLowerCase() })) }; }
    if (r.errCode === 'cancelled') return { ...base, status: 'cancelled', files: [] };
    if (r.errCode === 'asus_unavailable') return null;
    return { ...base, status: 'failed', code: 'other', reason: M('yt_asus_failed', { code: r.errCode ?? 'unknown' }), files: [] };
  } finally { clearInterval(iv); }
}

async function downloadItem(job, item, plan, destDir, ctx, pos, slot) {
  const base = { id: item.id, title: item.title };
  if (job.cancelled) return { ...base, status: 'cancelled', files: [] };

  // Déjà présent ? (même vidéo, même format, même qualité)
  const existing = findExistingYoutube(item.id, plan.ext, plan.tag);
  if (existing) {
    return { ...base, status: 'skipped', reason: M('yt_already_present', { rel: existing.rel }), files: [] };
  }

  // Place réellement utilisable : quota/disque, moins ce que les autres téléchargements en cours vont encore écrire
  const budget = Math.min(downloadBudgetBytes() - reservedBytesExcept(slot), ctx.L.maxFileBytes);
  if (budget < MIN_BUDGET_BYTES) {
    const rf = await remoteFallback(job, item, plan, ctx, pos); if (rf) return rf;       // plus de place sur la VM → ASUS
    return { ...base, status: 'nospace', code: 'nospace', reason: M('yt_storage_full', { left: humanBytes(Math.max(0, budget)) }), files: [] };
  }

  const tmp = path.join(YOUTUBE_TMP_DIR, `${job.id}_${item.id}`);
  rmrf(tmp);
  fs.mkdirSync(tmp, { recursive: true });

  const tagSuffix = plan.tag ? ` ${plan.tag}` : '';
  const template = `${escTemplate(tmp)}/${escTemplate(item.prefix)}%(channel,uploader|YouTube).60B - %(title).120B [%(id)s]${escTemplate(tagSuffix)}.%(ext)s`;
  const url = item.url ?? `https://www.youtube.com/watch?v=${item.id}`; // item.url : surcharge réservée aux tests
  const common = await commonArgs({ cookieFile: ctx.cookieFile });

  let last = { code: 'other', message: M('yt_err_other'), errOut: '' };
  try {
    for (const fancy of [true, false]) {
      const args = [
        ...common,
        ...buildDownloadArgs({ plan, template, budgetBytes: budget, subtitles: job.subtitles, fancy, aria2c: ctx.hasAria, subLangs: ctx.L.subLangs }),
        url,
      ];
      const r = await runYtDlp(args, { job, tmp, budget, timeoutMs: ctx.L.itemTimeoutMs, pos, item, slot });
      if (job.cancelled) return { ...base, status: 'cancelled', files: [] };

      if (r.overBudget) { const rf = await remoteFallback(job, item, plan, ctx, pos); if (rf) return rf; }   // le fichier dépasse la place de la VM → on le refait sur ASUS
      if (r.overBudget) return { ...base, status: 'failed', code: 'toobig', reason: M('yt_over_budget', { size: humanBytes(budget) }), files: [] };
      if (r.timedOut) return { ...base, status: 'failed', code: 'timeout', reason: M('yt_item_timeout', { min: Math.round(ctx.L.itemTimeoutMs / 60000) }), files: [] };

      const produced = collectOutputs(tmp);
      if (r.code === 0 && produced.length) {
        const moved = moveOutputs(produced, destDir);
        const size = moved.reduce((s, f) => s + f.size, 0);
        console.log(`[YouTube] ✔ ${item.id} → ${moved.map(f => f.name).join(', ')} (${humanBytes(size)})`);
        return { ...base, status: 'ok', files: moved };
      }
      if (r.code === 0 && !produced.length) {
        return { ...base, status: 'skipped', reason: plan.mode === 'thumbnail' ? M('yt_no_thumb') : M('yt_filtered'), files: [] };
      }

      last = { ...explainError(r.errOut), errOut: r.errOut };
      console.warn(`[YouTube] failed (${fancy ? 'try 1' : 'try 2'}) for ${item.id}: ${r.errOut.slice(-400)}`);
      // Erreurs "définitives" : inutile de retenter avec des options simplifiées.
      if (last.code !== 'other' && last.code !== 'format') break;
      for (const f of fs.readdirSync(tmp)) rmrf(path.join(tmp, f));
    }
  } finally {
    rmrf(tmp);
  }

  const detail = last.code === 'other' ? ` \`${last.errOut.trim().split('\n').slice(-1)[0]?.slice(0, 200) ?? ''}\`` : '';
  return { ...base, status: 'failed', code: last.code, reason: last.message + detail, files: [] };
}

/** Lance yt-dlp (nice) avec surveillance : annulation, délai max, dépassement de budget disque. Le débit est régulé par le gouverneur. */
function runYtDlp(args, { job, tmp, budget, timeoutMs, pos, item, slot }) {
  return new Promise((resolve) => {
    const proc = spawn('nice', ['-n', '10', 'yt-dlp', ...args], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    job.proc = proc;
    slot.attach(proc, () => dirSize(tmp)); // mesure = octets écrits dans le dossier temporaire
    let errOut = ''; let timedOut = false; let overBudget = false; let buf = ''; let lastEmit = 0;

    const timer = setTimeout(() => { timedOut = true; killGroup(proc); setTimeout(() => killGroup(proc, 'SIGKILL'), 5000); }, timeoutMs);
    const watchdog = setInterval(() => {
      if (dirSize(tmp) > budget) { overBudget = true; killGroup(proc); setTimeout(() => killGroup(proc, 'SIGKILL'), 5000); }
    }, 4000);

    const onData = (d) => {
      buf += d.toString();
      const lines = buf.split(/[\r\n]+/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const m = line.match(/\[download\]\s+([\d.]+)%(?:.*?at\s+(\S+))?(?:.*?ETA\s+(\S+))?/);
        if (m && Date.now() - lastEmit > 2000) {
          lastEmit = Date.now();
          job.progress = { percent: parseFloat(m[1]), speed: m[2] ?? null, eta: m[3] ?? null, ...pos, title: item.title };
          safeCall(job.cb.onProgress, job.progress);
        }
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', (d) => { errOut = (errOut + d.toString()).slice(-4000); });

    const finish = (code) => {
      clearTimeout(timer); clearInterval(watchdog);
      job.proc = null;
      resolve({ code, errOut, timedOut, overBudget });
    };
    proc.on('error', (e) => { errOut += e.message; finish(-1); });
    proc.on('close', (code) => finish(code));
  });
}


/** Fichiers finis dans le dossier temporaire (ignore .part, .ytdl, .json, vignettes intermédiaires…). */
function collectOutputs(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .map(n => ({ name: n, ext: path.extname(n).slice(1).toLowerCase(), full: path.join(dir, n) }))
    .filter(f => KEEP_EXT.has(f.ext))
    .map(f => { try { return { ...f, size: fs.statSync(f.full).size }; } catch { return null; } })
    .filter(f => f && f.size > 0);
}

function moveOutputs(files, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const out = [];
  for (const f of files) {
    const target = path.join(destDir, f.name);
    if (fs.existsSync(target)) { try { fs.unlinkSync(f.full); } catch { /* ok */ } continue; }
    try {
      fs.renameSync(f.full, target);
    } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      fs.copyFileSync(f.full, target);
      fs.unlinkSync(f.full);
    }
    out.push({ name: f.name, path: target, rel: path.relative(YOUTUBE_DIR, target), size: f.size, ext: f.ext });
  }
  return out;
}

// Réutilisés par le lecteur audio (/listen) : mêmes cookies et même runtime JS que les téléchargements.
export { commonArgs as ytCommonArgs, resolveCookieFile as ytCookieFile };
