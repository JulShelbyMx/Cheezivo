// src/handlers/mediaJobs.js — téléchargement multi-plateformes (YouTube, Twitch, TikTok, Instagram, X…) sur Oracle OU sur ASUS.
// Règle : Oracle d'abord. Si Oracle n'a pas la place (quota / disque), ou si un téléchargement local dépasse l'espace, bascule automatique vers ASUS.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildArgs, runYtDlp, detectPlatform, collectOutputs, probe, explainError as classify } from '../../services/common/media.js';
import { loadCookies, cookieCopy, remapCookieError } from '../../services/common/cookies.js';
import { fetchYoutubeThumbnails } from '../../services/common/thumbnails.js';
import { assertPublicUrl } from '../../services/common/net.js';
import { dirSize, rmrf, safeName } from '../../services/common/safe.js';
import { YOUTUBE_DIR, YOUTUBE_TMP_DIR, LOCAL_ENABLED, ensureDirs, downloadBudgetBytes } from './storage.js';
import { acquire, reservedBytesExcept } from './governor.js';
import { asusEnabled, asusStatus, asusUsableCached, asusStartJob, asusWaitJob, asusCancelJob } from './remoteStorage.js';

export const MIN_LOCAL_BYTES = 150 * 1024 * 1024;
const LEVEL = { video: 2, audio: 2, thumbnail: 4, info: 4, subtitles: 4 };

/** Décision pure (testable) : où télécharger ? → { target:'local'|'asus'|'none', why } */
export function decideTarget({ destination = 'auto', estBytes = 0, localBudget, asusUsable, localEnabled = true }) {
  const need = Math.max(MIN_LOCAL_BYTES, Math.ceil(estBytes * 1.1));
  if (destination === 'asus') return asusUsable >= need ? { target: 'asus', why: 'requested' } : { target: 'none', why: 'asus_unavailable' };
  if (destination === 'oracle') return localEnabled && localBudget >= need ? { target: 'local', why: 'requested' } : { target: 'none', why: 'local_full' };
  if (localEnabled && localBudget >= need) return { target: 'local', why: 'default' };
  if (asusUsable >= need) return { target: 'asus', why: 'overflow' };
  return { target: 'none', why: localEnabled ? (asusUsable > 0 ? 'no_space_anywhere' : 'local_full') : 'storage_off' };
}

/** Cookies d'une plateforme d'après la configuration EXISTANTE (YOUTUBE_COOKIES_FILE, TWITCH_COOKIES_FILE, YTDLP_COOKIES_FILE… ou le fichier par défaut de /var/lib/cheesebot). Jamais journalisé. */
export function cookiesTextFor(platformId) { return loadCookies(platformId); }

/** Lecture d'un lien (titre, durée, direct ?) avec les cookies existants — sur une copie temporaire, le fichier d'origine n'est jamais touché. */
export async function probeUrl(url, plat) {
  const ck = loadCookies(plat.id); const copy = cookieCopy(ck?.text, YOUTUBE_TMP_DIR);
  try { const r = await probe(url, { cookiesFile: copy.file }); return r.ok ? r : { ...r, errCode: remapCookieError(r.errCode, ck) }; } finally { copy.cleanup(); }
}

/** Miniatures YouTube (toutes tailles, directs et vidéos à limite d'âge compris : le CDN d'images est public). Écrit dans le dossier des téléchargements. */
async function thumbnails({ spec, plat, signal }) {
  ensureDirs(); const tmp = path.join(YOUTUBE_TMP_DIR, `t_${crypto.randomBytes(5).toString('hex')}`);
  try {
    const ck = loadCookies(plat.id);
    const r = await fetchYoutubeThumbnails({ url: spec.url, outDir: tmp, format: ['jpg', 'png', 'webp'].includes(spec.format) ? spec.format : 'jpg', all: spec.allSizes === true, signal,
      probe: async () => { const p = await probeUrl(spec.url, plat); return p.ok ? { title: p.title, isLive: p.isLive } : { errCode: p.errCode }; } });
    if (!r.ok) return { ok: false, files: [], errCode: r.errCode === 'age_thumb' ? (ck ? 'cookies_rejected' : 'age_thumb') : r.errCode };
    const dest = path.join(YOUTUBE_DIR, plat.id); fs.mkdirSync(dest, { recursive: true }); const files = [];
    for (const f of r.files) { let name = safeName(f.name); let target = path.join(dest, name); if (fs.existsSync(target)) { const ext = path.extname(name); name = `${name.slice(0, name.length - ext.length)} (${Date.now() % 100000})${ext}`; target = path.join(dest, name); } fs.copyFileSync(f.path, target); files.push({ name, path: target, rel: path.relative(YOUTUBE_DIR, target), size: f.size, where: 'oracle' }); }
    return { ok: true, where: 'oracle', files, isLive: r.isLive };
  } finally { rmrf(tmp); }
}

/**
 * @param {object} o { spec, label, destination, estBytes, onProgress, signal, userId }
 * @returns {Promise<{ok:boolean, where?:'oracle'|'asus', files:object[], errCode?:string, detail?:string, overflow?:boolean}>}
 */
export async function downloadMedia({ spec, label = '', destination = 'auto', estBytes = 0, onProgress, signal, level } = {}) {
  let url; try { url = await assertPublicUrl(spec.url); } catch (e) { return { ok: false, files: [], errCode: e.message }; }
  spec = { ...spec, url }; const plat = detectPlatform(url);
  if (asusEnabled()) await asusStatus();                                      // rafraîchit le cache (rapide, ne lève jamais)
  const mode = spec.mode ?? 'video';
  if (mode === 'thumbnail' && plat.id === 'youtube') return thumbnails({ spec, plat, signal });      // quelques Ko : pas de file d'attente, pas d'ASUS
  const d = decideTarget({ destination, estBytes, localBudget: LOCAL_ENABLED ? downloadBudgetBytes() : 0, asusUsable: asusUsableCached(), localEnabled: LOCAL_ENABLED });
  if (d.target === 'none') return { ok: false, files: [], errCode: d.why };
  if (d.target === 'asus') return remote({ spec, plat, signal, onProgress, overflow: d.why === 'overflow' });
  const r = await local({ spec, plat, label: label || url, level: level ?? LEVEL[mode] ?? 2, estBytes, signal, onProgress });
  if (!r.ok && ['too_big', 'nospace'].includes(r.errCode) && destination === 'auto' && asusUsableCached() >= MIN_LOCAL_BYTES && !signal?.aborted) return remote({ spec, plat, signal, onProgress, overflow: true });
  return r;
}

async function local({ spec, plat, label, level, estBytes, signal, onProgress }) {
  ensureDirs(); fs.mkdirSync(YOUTUBE_TMP_DIR, { recursive: true });
  const pending = acquire({ kind: 'youtube', level, estBytes, label: `${plat.name} · ${label}` });
  const onAbort = () => pending.cancel(); signal?.addEventListener('abort', onAbort, { once: true });
  const slot = await pending.promise; signal?.removeEventListener('abort', onAbort);
  if (!slot) return { ok: false, files: [], errCode: 'cancelled' };
  const tmp = path.join(YOUTUBE_TMP_DIR, `m_${crypto.randomBytes(5).toString('hex')}`); fs.mkdirSync(tmp, { recursive: true });
  try {
    const budget = downloadBudgetBytes() - reservedBytesExcept(slot);
    if (budget < MIN_LOCAL_BYTES) return { ok: false, files: [], errCode: 'nospace' };
    const ck = cookiesTextFor(plat.id); const copy = cookieCopy(ck?.text, tmp);          // copie 0600 dans le dossier temporaire (effacé en fin de tâche)
    const args = buildArgs(spec, { outDir: tmp, cookiesFile: copy.file, budgetBytes: budget });
    const r = await runYtDlp(args, { outDir: tmp, signal, budgetBytes: budget, onProgress: p => onProgress?.({ ...p, percent: p.total ? Math.min(100, (p.downloaded / p.total) * 100) : null }), onSpawn: (proc) => slot.attach(proc, () => dirSize(tmp)),
      timeoutMs: parseFloat(process.env.YOUTUBE_ITEM_TIMEOUT_MIN ?? '240') * 60_000 });
    if (r.cancelled) return { ok: false, files: [], errCode: 'cancelled' };
    if (r.timedOut) return { ok: false, files: [], errCode: 'timeout' };
    if (r.code !== 0 || !r.files.length) return { ok: false, files: [], errCode: remapCookieError(r.errCode ?? (r.code === 0 ? 'empty' : 'unknown'), ck), detail: String(r.stderr).split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 200) };
    const dest = path.join(YOUTUBE_DIR, plat.id); fs.mkdirSync(dest, { recursive: true }); const files = [];
    for (const f of r.files) {
      let name = safeName(f.name); let target = path.join(dest, name); if (fs.existsSync(target)) { const ext = path.extname(name); name = `${name.slice(0, name.length - ext.length)} (${Date.now() % 100000})${ext}`; target = path.join(dest, name); }
      try { fs.renameSync(f.abs, target); } catch (e) { if (e.code !== 'EXDEV') throw e; fs.copyFileSync(f.abs, target); fs.unlinkSync(f.abs); }
      files.push({ name, path: target, rel: path.relative(YOUTUBE_DIR, target), size: f.size, where: 'oracle' });
    }
    return { ok: true, where: 'oracle', files };
  } finally { rmrf(tmp); slot.release(); }
}

async function remote({ spec, plat, signal, onProgress, overflow }) {
  const ck = cookiesTextFor(plat.id);
  let job; try { job = await asusStartJob(spec, { cookies: ck?.text ?? null }); } catch (e) { return { ok: false, files: [], errCode: e.code === 'private_url' || e.code === 'invalid_url' ? e.code : 'asus_unavailable', detail: e.message }; }
  let done; try { done = await asusWaitJob(job.id, { signal, onProgress: (j) => { const p = j.progress; if (p) onProgress?.({ ...p, percent: p.total ? Math.min(100, (p.downloaded / p.total) * 100) : null, where: 'asus' }); } }); }
  catch (e) { return { ok: false, files: [], errCode: e.code === 'cancelled' ? 'cancelled' : 'asus_unavailable', detail: e.message }; }
  if (done.status === 'done') return { ok: true, where: 'asus', overflow, jobId: done.id, files: done.files.map(f => ({ name: f.name, rel: `asus:${f.rel}`, size: f.size, where: 'asus' })) };
  return { ok: false, files: [], errCode: remapCookieError(done.errCode ?? 'unknown', ck), detail: done.error ?? undefined, where: 'asus' };
}
export { classify, asusCancelJob, remapCookieError };
