// src/handlers/fileServer.js
// ─────────────────────────────────────────────────────────────────────────────
// Liens de téléchargement directs pour /files. Permet de récupérer un fichier de
// la VM sur ton PC ou ton téléphone sans FileZilla.
//
// MODÈLE DE SÉCURITÉ (à lire avant de toucher quoi que ce soit)
//   • Ce serveur n'écoute QUE sur 127.0.0.1. Internet n'y accède jamais
//     directement : c'est Caddy (HTTPS, certificat automatique) qui relaie.
//   • Aucune URL n'est devinable : /d/<jeton de 256 bits aléatoires>/…  Pas de
//     page d'accueil, pas de liste de fichiers, pas de chemin dans l'URL — le
//     jeton désigne un fichier (ou un dossier) précis choisi par un admin dans
//     Discord, le client ne peut JAMAIS demander un autre chemin.
//   • Les jetons vivent en mémoire seulement : un redémarrage du bot les révoque
//     tous. Ils expirent seuls (durée choisie, 24 h max) et ont un nombre
//     maximum de téléchargements.
//   • Chaque fichier servi est revérifié à la volée : realpath dans l'un des 3
//     dossiers autorisés, pas de lien symbolique, fichier régulier, extension
//     autorisée, session de live en cours exclue.
//   • Toute requête invalide répond le même 404 muet. Trop d'essais ratés depuis
//     une IP → blocage temporaire (429).
//   • Limites de flux simultanés (par lien et global) : un lien ne peut pas
//     saturer la VM.
// ─────────────────────────────────────────────────────────────────────────────

import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { RECORD_DIR, DOWNLOAD_DIR, YOUTUBE_DIR } from './storage.js';
import { activeSessionDirs } from './recorder.js';
import { M } from '../utils/lang.js';
import { t } from '../locales/index.js';

const DATE_LOCALES = { EN: 'en-GB', FR: 'fr-FR', ES: 'es-ES', DE: 'de-DE', IT: 'it-IT', PT: 'pt-BR' };

// ─── Configuration ───────────────────────────────────────────────────────────

const envNum = (k, d) => { const v = parseFloat(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
export const filesConfig = () => ({
  publicUrl: (process.env.FILES_PUBLIC_URL || '').trim().replace(/\/+$/, ''),
  port: Math.floor(envNum('FILES_PORT', 8787)),
  maxLinkMs: envNum('FILES_LINK_MAX_HOURS', 24) * 3_600_000,
  maxActiveLinks: Math.floor(envNum('FILES_MAX_ACTIVE_LINKS', 20)),
  maxStreams: Math.floor(envNum('FILES_MAX_STREAMS', 6)),
  maxStreamsPerLink: 3,
});

export const filesEnabled = () => filesConfig().publicUrl.startsWith('http');

export const ROOTS = [
  { key: 'youtube', label: 'YouTube', dir: YOUTUBE_DIR, deletable: true },
  { key: 'download', label: 'VOD Twitch', dir: DOWNLOAD_DIR, deletable: true },
  { key: 'record', label: 'Lives', dir: RECORD_DIR, deletable: true },
];

const ALLOWED_EXT = new Set([
  'mp4', 'mkv', 'webm', 'mov', 'mp3', 'm4a', 'opus', 'flac', 'wav', 'aac', 'ogg',
  'jpg', 'jpeg', 'png', 'webp', 'srt', 'vtt',
]);
const MAX_DEPTH = 3;

// ─── Index des fichiers (cache court) ────────────────────────────────────────

let cache = { at: 0, data: null };
export function invalidateIndex() { cache = { at: 0, data: null }; }

const idOf = (rel) => crypto.createHash('sha1').update(rel).digest('hex').slice(0, 12);

/** Sécurité : `abs` doit exister, être un fichier/dossier réel (pas un lien symbolique) et rester DANS `rootDir`. */
export function safeResolve(abs, rootDir, { wantDir = false } = {}) {
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return null;
    if (wantDir ? !st.isDirectory() : !st.isFile()) return null;
    const real = fs.realpathSync(abs);
    const realRoot = fs.realpathSync(rootDir);
    if (real === realRoot || !real.startsWith(realRoot + path.sep)) return null;
    return { real, stat: st };
  } catch {
    return null;
  }
}

const extOf = (n) => path.extname(n).slice(1).toLowerCase();

function walk(root, activeDirs) {
  const files = []; const dirs = [];
  const visit = (dir, depth) => {
    if (activeDirs.has(dir)) return; // enregistrement de live en cours : on n'y touche pas
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    let dirFiles = 0; let dirSize = 0; let dirMtime = 0;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH) visit(full, depth + 1);
      } else if (e.isFile() && ALLOWED_EXT.has(extOf(e.name))) {
        let st; try { st = fs.statSync(full); } catch { continue; }
        if (!st.size) continue;
        const rel = `${root.key}/${path.relative(root.dir, full).split(path.sep).join('/')}`;
        files.push({ type: 'file', id: idOf(rel), rootKey: root.key, rootLabel: root.label, rel, name: e.name, abs: full, size: st.size, mtime: st.mtimeMs });
        dirFiles++; dirSize += st.size; dirMtime = Math.max(dirMtime, st.mtimeMs);
      }
    }
    // un dossier (playlist, session de live) = unité téléchargeable en un lien
    if (depth > 0 && dirFiles > 0) {
      const rel = `${root.key}/${path.relative(root.dir, dir).split(path.sep).join('/')}`;
      dirs.push({ type: 'dir', id: idOf(`${rel}/`), rootKey: root.key, rootLabel: root.label, rel, name: path.basename(dir), abs: dir, size: dirSize, count: dirFiles, mtime: dirMtime });
    }
  };
  visit(root.dir, 0);
  return { files, dirs };
}

/** Tous les fichiers et dossiers téléchargeables, le plus récent d'abord. */
export function indexEntries({ fresh = false } = {}) {
  if (!fresh && cache.data && Date.now() - cache.at < 3000) return cache.data;
  let active = new Set();
  try { active = activeSessionDirs(); } catch { /* recorder not loaded (tests) */ }
  const all = [];
  for (const r of ROOTS) {
    const { files, dirs } = walk(r, active);
    all.push(...files, ...dirs);
  }
  all.sort((a, b) => b.mtime - a.mtime);
  cache = { at: Date.now(), data: all };
  return all;
}

export function findEntry(id) {
  return indexEntries({ fresh: true }).find(e => e.id === id) ?? null;
}

const rootOf = (key) => ROOTS.find(r => r.key === key);

// ─── Liens (en mémoire) ──────────────────────────────────────────────────────

const links = new Map(); // sha256(token) → lien
const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');

function purge() {
  const now = Date.now();
  for (const [h, l] of links) if (l.expiresAt <= now || l.uses >= l.maxUses) { if (!l.streams) links.delete(h); }
}
const purgeTimer = setInterval(purge, 60_000);
purgeTimer.unref?.();

/**
 * Crée un lien pour un fichier ou un dossier de l'index.
 * @returns {{ok:true, url:string, expiresAt:number, link:object}|{ok:false, reason:string}}
 */
export function createLink(entry, { ttlMs = 3_600_000, maxUses = 3, userId = null, lang = 'EN' } = {}) {
  const cfg = filesConfig();
  if (!filesEnabled()) return { ok: false, reason: M('fs_disabled') };
  purge();
  if (links.size >= cfg.maxActiveLinks) return { ok: false, reason: M('fs_too_many', { max: cfg.maxActiveLinks }) };

  const root = rootOf(entry.rootKey);
  if (!root) return { ok: false, reason: M('fs_forbidden_dir') };

  let files;
  if (entry.type === 'file') {
    const r = safeResolve(entry.abs, root.dir);
    if (!r) return { ok: false, reason: M('fs_notfound_file') };
    files = [{ name: entry.name, abs: entry.abs, size: r.stat.size }];
  } else {
    if (!safeResolve(entry.abs, root.dir, { wantDir: true })) return { ok: false, reason: M('fs_notfound_dir') };
    files = indexEntries({ fresh: true })
      .filter(e => e.type === 'file' && e.abs.startsWith(entry.abs + path.sep) && path.dirname(e.abs) === entry.abs)
      .map(e => ({ name: e.name, abs: e.abs, size: e.size }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (!files.length) return { ok: false, reason: M('fs_empty_dir') };
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const ttl = Math.min(Math.max(60_000, ttlMs), cfg.maxLinkMs);
  const link = {
    kind: entry.type, rootKey: entry.rootKey, rel: entry.rel, name: entry.name, files,
    totalSize: files.reduce((s, f) => s + f.size, 0),
    expiresAt: Date.now() + ttl,
    maxUses: entry.type === 'dir' ? Math.max(1, maxUses) * files.length : Math.max(1, maxUses),
    uses: 0, served: 0, streams: 0, userId, lang, createdAt: Date.now(),
  };
  links.set(hashToken(token), link);

  const url = entry.type === 'file'
    ? `${cfg.publicUrl}/d/${token}/${encodeURIComponent(entry.name)}`
    : `${cfg.publicUrl}/d/${token}/`;
  return { ok: true, url, expiresAt: link.expiresAt, link };
}

export function activeLinks(userId = null) {
  purge();
  return [...links.values()].filter(l => userId == null || l.userId === userId);
}

export function revokeLinks({ userId = null, rel = null } = {}) {
  let n = 0;
  for (const [h, l] of links) {
    if ((userId == null || l.userId === userId) && (rel == null || l.rel === rel || l.rel.startsWith(`${rel}/`))) { links.delete(h); n++; }
  }
  return n;
}

// ─── Anti-bruteforce ─────────────────────────────────────────────────────────

const failures = new Map(); // ip → { count, first, until }
const FAIL_WINDOW = 10 * 60_000; const FAIL_MAX = 8; const BAN_MS = 15 * 60_000;

function isBanned(ip) {
  const f = failures.get(ip);
  return !!(f && f.until && f.until > Date.now());
}
function recordFailure(ip) {
  const now = Date.now();
  let f = failures.get(ip);
  if (!f || now - f.first > FAIL_WINDOW) f = { count: 0, first: now, until: 0 };
  f.count++;
  if (f.count >= FAIL_MAX) { f.until = now + BAN_MS; console.warn(`[Files] IP blocked for 15 min after ${f.count} invalid attempts: ${ip}`); }
  failures.set(ip, f);
  if (failures.size > 5000) for (const [k, v] of failures) if (now - v.first > FAIL_WINDOW && v.until < now) failures.delete(k);
}

// ─── Serveur HTTP ────────────────────────────────────────────────────────────

const SEC_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

let globalStreams = 0;

function clientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',').pop().trim();
  return req.socket.remoteAddress || 'unknown';
}

function notFound(res, ip, count = true) {
  if (count && ip) recordFailure(ip);
  res.writeHead(404, { ...SEC_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': 9 });
  res.end('Not found');
}

const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function human(n) {
  const u = ['o', 'Ko', 'Mo', 'Go', 'To']; let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : 2).replace('.', ',')} ${u[i]}`;
}

function dirPage(token, link) {
  const rows = link.files.map((f, i) =>
    `<li><a href="/d/${token}/${i}/${encodeURIComponent(f.name)}" download>${esc(f.name)}</a><span>${human(f.size)}</span></li>`).join('');
  const html = `<!doctype html><html lang="${esc(String(link.lang ?? 'EN').toLowerCase())}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(t('fs_page_title', link.lang ?? 'EN'))}</title>
<style>:root{color-scheme:dark light}body{font:16px/1.5 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:24px 16px;background:#14161a;color:#e8e8ea}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 20px;color:#9a9aa3}ul{list-style:none;padding:0;margin:0}
li{display:flex;justify-content:space-between;gap:16px;padding:12px 14px;margin-bottom:8px;border-radius:10px;background:#1d2026}
a{color:#f5c542;text-decoration:none;word-break:break-word}a:hover{text-decoration:underline}span{color:#9a9aa3;white-space:nowrap}</style></head>
<body><h1>📁 ${esc(link.name)}</h1><p>${esc(t('fs_page_info', link.lang ?? 'EN', { n: link.files.length, size: human(link.totalSize), until: new Date(link.expiresAt).toLocaleString(DATE_LOCALES[link.lang] ?? 'en-GB') }))}</p><ul>${rows}</ul></body></html>`;
  return html;
}

function parseRange(header, size) {
  if (!header) return { start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start; let end;
  if (m[1] === '') { // suffixe : les N derniers octets
    const n = parseInt(m[2], 10);
    if (!n) return null;
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
  }
  if (!Number.isFinite(start) || start > end || start >= size) return null;
  return { start, end, partial: true };
}

function serveFile(req, res, link, file, ip) {
  const root = rootOf(link.rootKey);
  const r = root && safeResolve(file.abs, root.dir);
  if (!r) return notFound(res, ip, false);
  const size = r.stat.size;

  const range = parseRange(req.headers.range, size);
  if (!range) {
    res.writeHead(416, { ...SEC_HEADERS, 'Content-Range': `bytes */${size}` });
    return res.end();
  }
  const cfg = filesConfig();
  if (link.streams >= cfg.maxStreamsPerLink || globalStreams >= cfg.maxStreams) {
    res.writeHead(429, { ...SEC_HEADERS, 'Retry-After': '10', 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Too many downloads in progress, retry in a few seconds.');
  }

  const ascii = file.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const length = range.end - range.start + 1;
  const headers = {
    ...SEC_HEADERS,
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
    'Accept-Ranges': 'bytes',
    'Content-Length': length,
  };
  if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
  res.writeHead(range.partial ? 206 : 200, headers);

  if (req.method === 'HEAD') return res.end();

  link.streams++; globalStreams++;
  let sent = 0;
  const stream = fs.createReadStream(r.real, { start: range.start, end: range.end, highWaterMark: 256 * 1024 });
  stream.on('data', (c) => { sent += c.length; });
  let closed = false;
  const done = () => {
    if (closed) return; closed = true;
    link.streams--; globalStreams--;
    // un "téléchargement" est compté quand le total d'octets envoyés atteint la taille du fichier (les reprises comptent pour un seul)
    link.served += sent;
    while (link.served >= size) { link.uses++; link.served -= size; }
    if (sent >= length && range.end === size - 1) console.log(`[Files] ✔ ${file.name} (${human(size)}) → ${ip}`);
  };
  res.on('close', () => { stream.destroy(); done(); });
  stream.on('error', () => { res.destroy(); done(); });
  stream.pipe(res);
}

function handler(req, res) {
  const ip = clientIp(req);
  if (isBanned(ip)) {
    res.writeHead(429, { ...SEC_HEADERS, 'Retry-After': '900', 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Too many requests');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return notFound(res, ip);

  let segs;
  try {
    const pathname = req.url.split('?')[0].split('#')[0];
    segs = pathname.split('/').map(s => decodeURIComponent(s));
  } catch { return notFound(res, ip); }
  // attendu : ['', 'd', jeton, ...]
  if (segs.length < 3 || segs[0] !== '' || segs[1] !== 'd' || !/^[A-Za-z0-9_-]{43}$/.test(segs[2])) return notFound(res, ip);

  const token = segs[2];
  const link = links.get(hashToken(token));
  if (!link || link.expiresAt <= Date.now() || link.uses >= link.maxUses) return notFound(res, ip);

  if (link.kind === 'file') {
    return serveFile(req, res, link, link.files[0], ip);
  }
  // dossier : /d/<jeton>/ → page ; /d/<jeton>/<n>/<nom> → fichier n
  if (segs.length <= 3 || (segs.length === 4 && segs[3] === '')) {
    const html = dirPage(token, link);
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html), 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" });
    return res.end(req.method === 'HEAD' ? undefined : html);
  }
  const idx = /^\d{1,4}$/.test(segs[3]) ? parseInt(segs[3], 10) : -1;
  const file = link.files[idx];
  if (!file) return notFound(res, ip);
  return serveFile(req, res, link, file, ip);
}

let server = null;

/** Démarre le serveur (127.0.0.1 uniquement) si FILES_PUBLIC_URL est défini. */
export function startFileServer() {
  if (server) return server;
  if (!filesEnabled()) {
    console.log('[Files] Disabled (FILES_PUBLIC_URL is not set).');
    return null;
  }
  const { port } = filesConfig();
  server = http.createServer(handler);
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 40;
  server.on('clientError', (e, socket) => { try { socket.destroy(); } catch { /* ok */ } });
  server.on('error', (e) => { console.error(`[Files] Serveur HTTP impossible sur 127.0.0.1:${port} : ${e.message}`); server = null; });
  server.listen(port, '127.0.0.1', () => console.log(`[Files] ✅ Download links active (127.0.0.1:${port} → ${filesConfig().publicUrl})`));
  return server;
}

export function stopFileServer() {
  if (server) { server.close(); server = null; }
}

// ─── Suppression (utilisée par /files delete) ────────────────────────────────

/**
 * Supprime un fichier ou un dossier de l'index, après revérification complète.
 * @returns {{ok:boolean, reason?:string, freed?:number}}
 */
export function deleteEntry(entry) {
  const root = rootOf(entry.rootKey);
  if (!root || !root.deletable) return { ok: false, reason: M('fs_not_deletable') };
  const isDir = entry.type === 'dir';
  const r = safeResolve(entry.abs, root.dir, { wantDir: isDir });
  if (!r) return { ok: false, reason: M('fs_notfound') };
  if (isDir) {
    let active = new Set();
    try { active = activeSessionDirs(); } catch { /* tests */ }
    if ([...active].some(d => d === entry.abs || d.startsWith(entry.abs + path.sep))) return { ok: false, reason: M('fs_recording') };
  }
  try {
    fs.rmSync(r.real, { recursive: isDir, force: false });
    // supprime le dossier parent s'il est devenu vide (sauf la racine)
    if (!isDir) {
      const parent = path.dirname(r.real);
      if (parent !== fs.realpathSync(root.dir)) { try { fs.rmdirSync(parent); } catch { /* pas vide */ } }
    }
  } catch (e) {
    return { ok: false, reason: M('fs_delete_failed', { msg: e.message }) };
  }
  revokeLinks({ rel: entry.rel });
  invalidateIndex();
  console.log(`[Files] 🗑️ Deleted: ${entry.rel}`);
  return { ok: true, freed: entry.size };
}
