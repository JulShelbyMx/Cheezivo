// services/common/media.js — moteur de téléchargement multi-plateformes (yt-dlp) partagé par le bot, l'agent ASUS et le site d'outils.
// Pur côté construction des arguments (testable sans réseau) ; l'exécution est isolée dans runYtDlp().
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { dirSize, safeName } from './safe.js';

export const VIDEO_FORMATS = ['mp4', 'mkv', 'webm'];
export const AUDIO_FORMATS = ['mp3', 'm4a', 'opus', 'flac', 'wav', 'aac'];
export const IMAGE_FORMATS = ['jpg', 'png', 'webp'];
export const QUALITIES = ['best', '2160', '1440', '1080', '720', '480', '360', '240', '144'];
export const MODES = ['video', 'audio', 'thumbnail', 'info', 'subtitles'];

const PLATFORMS = [
  ['youtube', 'YouTube', /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/],
  ['twitch', 'Twitch', /(^|\.)(twitch\.tv)$/],
  ['tiktok', 'TikTok', /(^|\.)(tiktok\.com)$/],
  ['instagram', 'Instagram', /(^|\.)(instagram\.com)$/],
  ['x', 'X / Twitter', /(^|\.)(twitter\.com|x\.com|t\.co)$/],
  ['facebook', 'Facebook', /(^|\.)(facebook\.com|fb\.watch)$/],
  ['reddit', 'Reddit', /(^|\.)(reddit\.com|redd\.it)$/],
  ['vimeo', 'Vimeo', /(^|\.)(vimeo\.com)$/],
  ['soundcloud', 'SoundCloud', /(^|\.)(soundcloud\.com)$/],
  ['dailymotion', 'Dailymotion', /(^|\.)(dailymotion\.com|dai\.ly)$/],
  ['kick', 'Kick', /(^|\.)(kick\.com)$/],
  ['bilibili', 'Bilibili', /(^|\.)(bilibili\.com|b23\.tv)$/],
  ['bandcamp', 'Bandcamp', /(^|\.)(bandcamp\.com)$/],
  ['twitch-clips', 'Twitch', /(^|\.)(clips\.twitch\.tv)$/],
];

/** { id, name } de la plateforme d'un lien ; 'other' = site pris en charge par yt-dlp (1000+ sites) ou inconnu. */
export function detectPlatform(url) {
  let host = ''; try { host = new URL(url).hostname.toLowerCase(); } catch { /* invalide */ }
  const p = PLATFORMS.find(([, , re]) => re.test(host));
  return p ? { id: p[0] === 'twitch-clips' ? 'twitch' : p[0], name: p[1] } : { id: 'other', name: host || '?' };
}

/**
 * Construit la liste d'arguments yt-dlp. Aucune interprétation shell : chaque valeur est un argument séparé.
 * @param {object} spec { url, mode, quality, format, playlist, maxItems, subtitles, subLangs, clip:{start,end}, metadata }
 * @param {object} env  { outDir, cookiesFile, ffmpegDir, budgetBytes, aria2c, rateLimit }
 */
let _ytCaps = null;
/** Ce que sait faire le yt-dlp installé (une seule détection). Sans « --js-runtimes », YouTube échoue sur son défi anti-robot. */
export function ytdlpCaps(bin = process.env.YTDLP_BIN || 'yt-dlp') {
  if (_ytCaps?.bin === bin) return _ytCaps;
  let out = ''; try { const r = spawnSync(bin, ['--help'], { encoding: 'utf8', timeout: 10_000, maxBuffer: 8_000_000 }); out = `${r.stdout ?? ''}`; } catch { /* absent */ }
  _ytCaps = { bin, installed: out.length > 0, jsRuntimes: out.includes('--js-runtimes'), remoteComponents: out.includes('--remote-components') }; return _ytCaps;
}
/** Arguments communs aux invocations YouTube : réutilise le Node.js déjà présent (aucune installation en plus). */
export function jsRuntimeArgs(bin) { const c = ytdlpCaps(bin); const a = []; if (c.jsRuntimes) a.push('--js-runtimes', `node:${process.execPath}`); if (process.env.YOUTUBE_REMOTE_COMPONENTS === 'true' && c.remoteComponents) a.push('--remote-components', 'ejs:github'); return a; }

export function buildArgs(spec, env) {
  const mode = MODES.includes(spec.mode) ? spec.mode : 'video';
  const q = QUALITIES.includes(String(spec.quality)) ? String(spec.quality) : '1080';
  const a = ['--ignore-config', '--no-colors', '--newline', '--no-warnings', '--no-mtime', '--windows-filenames',
    '--socket-timeout', '30', '--retries', '10', '--fragment-retries', '10', '--concurrent-fragments', '4',
    '--progress-template', 'download:CZP %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s',
    '-o', path.join(env.outDir, '%(title).140B [%(id)s].%(ext)s')];
  if (spec.playlist) { a.push('--yes-playlist'); if (spec.maxItems > 0) a.push('--playlist-end', String(Math.floor(spec.maxItems))); a.push('--sleep-interval', '2'); }
  else a.push('--no-playlist');
  if (env.cookiesFile) a.push('--cookies', env.cookiesFile);
  if (env.jsRuntime !== false) a.push(...jsRuntimeArgs(env.bin));
  if (env.ffmpegDir) a.push('--ffmpeg-location', env.ffmpegDir);
  if (env.rateLimit > 0) a.push('--limit-rate', String(Math.floor(env.rateLimit)));
  if (env.budgetBytes > 0 && Number.isFinite(env.budgetBytes)) a.push('--max-filesize', String(Math.floor(env.budgetBytes)));
  if (env.aria2c) a.push('--downloader', 'aria2c', '--downloader-args', 'aria2c:-x 8 -s 8 -k 4M --summary-interval=0 --file-allocation=none');
  if (spec.clip && (spec.clip.start || spec.clip.end)) a.push('--download-sections', `*${spec.clip.start || '0'}-${spec.clip.end || 'inf'}`, '--force-keyframes-at-cuts');
  if (spec.metadata !== false && mode !== 'thumbnail') a.push('--embed-metadata');

  if (mode === 'video') {
    const h = q === 'best' ? '' : `[height<=${q}]`;
    const wm = '[format_note!*=watermarked]';                      // TikTok : privilégie la version SANS filigrane quand elle existe
    a.push('-f', `bv*${h}${wm}+ba/b${h}${wm}/bv*${h}+ba/b${h}/b`);
    const fmt = VIDEO_FORMATS.includes(spec.format) ? spec.format : 'mp4';
    a.push('--merge-output-format', fmt);
    if (fmt === 'mp4') a.push('-S', 'vcodec:h264,res,acodec:aac');
    if (spec.subtitles) a.push('--write-subs', '--write-auto-subs', '--sub-langs', spec.subLangs || 'fr,en', '--convert-subs', 'srt');
  } else if (mode === 'audio') {
    const fmt = AUDIO_FORMATS.includes(spec.format) ? spec.format : 'mp3';
    a.push('-f', 'bestaudio/best', '-x', '--audio-format', fmt, '--audio-quality', '0');
  } else if (mode === 'thumbnail') {
    const fmt = IMAGE_FORMATS.includes(spec.format) ? spec.format : 'jpg';
    a.push('--skip-download', '--write-thumbnail', '--convert-thumbnails', fmt);
  } else if (mode === 'subtitles') {
    a.push('--skip-download', '--write-subs', '--write-auto-subs', '--sub-langs', spec.subLangs || 'fr,en', '--convert-subs', 'srt');
  } else if (mode === 'info') {
    a.push('--skip-download', '--write-info-json', '--no-write-playlist-metafiles');
  }
  a.push('--', spec.url);                                          // « -- » : le lien ne peut jamais être pris pour une option
  return a;
}

/** Transforme la sortie d'erreur de yt-dlp en code stable (le bot / le site l'affichent dans leur langue). */
export function explainError(err = '') {
  const t = String(err);
  const rules = [
    ['rate_limited', /HTTP Error 429|Too Many Requests|rate.?limit/i], ['private', /private video|is private|This video is private/i],
    ['bot_check', /confirm you.?re not a bot|not a bot/i], ['cookies_stale', /cookies.*(no longer valid|expired|rotated|invalid)/i],
    ['age', /confirm your age|age.?restricted|inappropriate for some users|age.?verification/i],
    ['login_required', /login required|sign in|log in|cookies|Instagram.*(login|rate)|empty media response|requiring login/i],
    ['geo', /not available in your country|geo.?restrict|blocked it in your country/i],
    ['members_only', /members.only|join this channel|subscriber.?only|subscribers? only/i], ['live_not_ended', /live event will begin|premieres in|is live/i],
    ['not_found', /HTTP Error 404|video unavailable|has been removed|does not exist|no longer available|not found|deleted/i],
    ['unsupported', /unsupported url|no suitable extractor|Unable to extract|no video formats|There is no video in this post/i],
    ['ffmpeg', /ffmpeg|ffprobe.*not found/i], ['too_big', /File is larger than max-filesize|larger than/i],
    ['blocked', /HTTP Error 403|Forbidden|captcha|bot/i], ['network', /Temporary failure|timed out|Connection (reset|refused)|Network is unreachable|Name or service not known|SSL/i],
  ];
  for (const [code, re] of rules) if (re.test(t)) return code;
  return 'unknown';
}

export const hasBinary = (bin) => { try { return spawnSync(bin, ['--version'], { stdio: 'ignore', timeout: 8000 }).status === 0; } catch { return false; } };

/** Fichiers produits (les parties .part / .ytdl sont ignorées), triés par nom. */
export function collectOutputs(dir) {
  let names; try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter(n => !/\.(part|ytdl|temp|tmp)$/i.test(n) && !n.startsWith('.')).sort()
    .map(n => ({ name: n, abs: path.join(dir, n), size: (() => { try { return fs.statSync(path.join(dir, n)).size; } catch { return 0; } })() }))
    .filter(f => f.size > 0);
}

function killGroup(proc, sig = 'SIGTERM') { try { process.kill(-proc.pid, sig); } catch { try { proc.kill(sig); } catch { /* fini */ } } }

/**
 * Lance yt-dlp. Surveille : annulation (AbortSignal), délai max, dépassement d'espace (taille du dossier de sortie).
 * @returns {Promise<{code:number, errCode:string|null, stderr:string, files:object[], overBudget:boolean, timedOut:boolean, cancelled:boolean}>}
 */
export function runYtDlp(args, { outDir, bin = process.env.YTDLP_BIN || 'yt-dlp', signal, timeoutMs = 4 * 3600_000, budgetBytes = Infinity, onProgress, onSpawn, nice = true } = {}) {
  return new Promise((resolve) => {
    fs.mkdirSync(outDir, { recursive: true });
    const cmd = nice && hasNice() ? 'nice' : bin; const argv = nice && hasNice() ? ['-n', '10', bin, ...args] : args;
    let proc; try { proc = spawn(cmd, argv, { stdio: ['ignore', 'pipe', 'pipe'], detached: true }); } catch (e) { return resolve({ code: -1, errCode: 'tools', stderr: String(e.message), files: [], overBudget: false, timedOut: false, cancelled: false }); }
    try { onSpawn?.(proc); } catch { /* le suivi ne doit jamais casser le téléchargement */ }
    let stderr = '', buf = '', overBudget = false, timedOut = false, cancelled = false, last = 0;
    const stop = () => { killGroup(proc); setTimeout(() => killGroup(proc, 'SIGKILL'), 5000).unref(); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const onAbort = () => { cancelled = true; stop(); }; if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const watch = setInterval(() => { if (Number.isFinite(budgetBytes) && dirSize(outDir) > budgetBytes) { overBudget = true; stop(); } }, 4000);
    proc.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line.startsWith('CZP ') && onProgress && Date.now() - last > 700) {
          last = Date.now(); const [, dl, tot, est, spd, eta] = line.split(/\s+/); const num = (v) => (v && v !== 'NA' && v !== 'None' ? Number(v) : 0);
          onProgress({ downloaded: num(dl), total: num(tot) || num(est), speed: num(spd), eta: num(eta) });
        }
      }
    });
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000); });
    const finish = (code) => { clearTimeout(timer); clearInterval(watch); if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ code, errCode: code === 0 ? null : (overBudget ? 'too_big' : explainError(stderr)), stderr, files: collectOutputs(outDir), overBudget, timedOut, cancelled }); };
    proc.on('error', (e) => { stderr += `\n${e.message}`; finish(-1); });
    proc.on('close', (code) => finish(code ?? -1));
  });
}
let _nice; const hasNice = () => (_nice ??= spawnSync('nice', ['true'], { stdio: 'ignore' }).status === 0);

/** Infos d'un lien sans télécharger : { ok, title, uploader, duration, isLive, entries, filesize, platform } (ou { ok:false, errCode }). */
export function probe(url, { cookiesFile, bin = process.env.YTDLP_BIN || 'yt-dlp', timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const args = ['--ignore-config', '--no-warnings', '--no-colors', '--dump-single-json', '--flat-playlist', '--playlist-end', '50', '--socket-timeout', '20', ...jsRuntimeArgs(bin)];
    if (cookiesFile) args.push('--cookies', cookiesFile); args.push('--', url);
    let out = '', err = ''; let p; try { p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return resolve({ ok: false, errCode: 'tools' }); }
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* fini */ } }, timeoutMs);
    p.stdout.on('data', d => { if (out.length < 8_000_000) out += d; }); p.stderr.on('data', d => { err = (err + d).slice(-4000); });
    p.on('error', () => { clearTimeout(t); resolve({ ok: false, errCode: 'tools' }); });
    p.on('close', (code) => {
      clearTimeout(t); if (code !== 0) return resolve({ ok: false, errCode: explainError(err) });
      let j; try { j = JSON.parse(out); } catch { return resolve({ ok: false, errCode: 'unsupported' }); }
      const entries = Array.isArray(j.entries) ? j.entries.length : 0;
      resolve({ ok: true, title: String(j.title ?? ''), uploader: String(j.uploader ?? j.channel ?? ''), duration: Number(j.duration) || 0, isLive: j.live_status === 'is_live' || j.is_live === true,
        entries, filesize: Number(j.filesize || j.filesize_approx) || 0, platform: detectPlatform(url), thumbnail: j.thumbnail ?? null });
    });
  });
}

export { safeName };
