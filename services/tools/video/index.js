// services/tools/video/index.js — hébergement vidéo : pages de lecture publiques (/v/<id>), iframe (/embed/<id>), flux (/media/<id>/…), gestion (API connectée).
// Les adresses publiques ne contiennent QUE l'identifiant aléatoire de la vidéo : ni chemin de stockage, ni IP de l'ASUS / Tailscale / Oracle interne.
// Protection : limites de flux simultanés (global + par visiteur), limiteur de requêtes, 404 identique pour « inconnu » et « privé », pas d'indexation.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { json, readJson, SECURITY_HEADERS } from '../../common/http.js';
import { FailLimiter, safeEqual } from '../../common/auth.js';
import { streamStore } from '../../common/storestream.js';
import { cleanRel } from '../store.js';
import { Library, library, isVideoId } from './library.js';
import { createTorrentModule } from '../torrent/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url)); const PUB = path.join(HERE, '..', 'public');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ASSETS = { '/player.js': ['player.js', 'text/javascript; charset=utf-8'], '/player.css': ['player.css', 'text/css; charset=utf-8'], '/vendor/hls.min.js': ['vendor/hls.min.js', 'text/javascript; charset=utf-8'] };

export function createVideoModule({ store, jm, cfg, fail, errOf, sessionOf }) {
  const lib = new Library({ store, dataDir: cfg.dataDir }); library.current = lib; lib.load().catch(() => {});
  const embedOrigins = (process.env.TOOLS_EMBED_ORIGINS ?? '*').split(',').map(s => s.trim()).filter(Boolean); const frameAncestors = embedOrigins.includes('*') ? '*' : embedOrigins.join(' ');
  const maxStreams = parseInt(process.env.TOOLS_MAX_STREAMS ?? '10', 10); const maxPerIp = parseInt(process.env.TOOLS_MAX_STREAMS_PER_IP ?? '4', 10); let streams = 0; const perIp = new Map();
  const hits = new FailLimiter({ max: 600, windowMs: 60_000, blockMs: 60_000 });
  const ipOf = (req) => (cfg.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket.remoteAddress || '?';
  const base = (req) => cfg.publicBase || `${req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`;
  const urls = (req, e) => { const b = base(req); return { page: `${b}/v/${e.id}`, embed: `${b}/embed/${e.id}`, direct: `${b}/media/${e.id}/video` }; };
  const iframeCode = (req, e, o = {}) => { const q = new URLSearchParams(); for (const k of ['autoplay', 'muted', 'loop', 'controls']) if (o[k] !== undefined) q.set(k, o[k] ? '1' : '0'); if (o.color) q.set('color', String(o.color).replace(/^#/, '')); if (o.t) q.set('t', String(o.t)); if (o.speed && o.speed !== 1) q.set('speed', String(o.speed)); const qs = q.toString();
    return `<iframe src="${urls(req, e).embed}${qs ? `?${qs}` : ''}" width="${o.width ?? 640}" height="${o.height ?? 360}" frameborder="0" allow="autoplay; fullscreen; picture-in-picture" allowfullscreen></iframe>`; };
  const pubView = (e) => ({ id: e.id, title: e.title, duration: e.duration, width: e.width, height: e.height, poster: e.poster ? `/media/${e.id}/poster.jpg` : null, subs: e.subs.map((s, i) => ({ lang: s.lang, label: s.label, src: `/media/${e.id}/sub/${i}.vtt` })), src: `/media/${e.id}/video`, hls: e.hls ? `/media/${e.id}/hls/index.m3u8` : null, player: e.player, mime: e.mime });
  const adminView = (req, e) => ({ ...e, views: lib.views[e.id] ?? 0, urls: urls(req, e), iframe: iframeCode(req, e), subs: e.subs.map(s => ({ file: s.file, lang: s.lang, label: s.label })) });

  const page = (e, embed) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(e.title)}</title><link rel="stylesheet" href="/player.css"></head>`
    + `<body class="${embed ? 'embed' : 'page'}" data-cfg="${esc(JSON.stringify(pubView(e)))}">${embed ? '<div id="pl" class="pl"></div>' : `<div class="wrap"><h1>${esc(e.title)}</h1><div id="pl" class="pl"></div></div>`}<noscript>JavaScript requis.</noscript><script src="/player.js"></script></body></html>`;
  const pageHdr = (embed) => ({ ...SECURITY_HEADERS, 'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors ${embed ? frameAncestors : "'none'"}; base-uri 'none'; form-action 'none'`, 'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store', ...(embed ? { 'X-Frame-Options': undefined } : {}) });
  const clean = (h) => Object.fromEntries(Object.entries(h).filter(([, v]) => v !== undefined));
  const nf = (res) => { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS, 'Cache-Control': 'no-store' }); res.end('Introuvable.'); return true; };
  const allowed = (req, e) => e && (e.visibility === 'public' || !!sessionOf(req));

  // Historique privé : identité stable du compte Cheezivo, indépendante du cookie/appareil.
  const historyFile = path.join(cfg.dataDir, 'video-history.json');
  let historyData = null;
  const getHistory = () => {
    if (historyData) return historyData;
    try {
      const d = JSON.parse(fs.readFileSync(historyFile, 'utf8'));
      historyData = d && typeof d === 'object' && d.users && typeof d.users === 'object'
        ? d : { version: 1, users: {} };
    } catch { historyData = { version: 1, users: {} }; }
    return historyData;
  };
  const saveHistory = () => {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    const tmp = `${historyFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(getHistory()), { mode: 0o600 });
    fs.renameSync(tmp, historyFile);
    try { fs.chmodSync(historyFile, 0o600); } catch {}
  };
  const historyOriginOK = (req) => {
    const o = req.headers.origin;
    if (!o) return true;
    try {
      const u = new URL(o);
      return u.host === req.headers.host || cfg.allowedOrigins.includes(u.origin);
    } catch { return false; }
  };
  const historyApi = async (req, res, p, method) => {
    const session = sessionOf(req);
    if (!session) return fail(res, 401, 'Connexion requise.'), true;

    if (method !== 'GET') {
      if (!['POST', 'DELETE'].includes(method)) return fail(res, 405, 'Méthode refusée.'), true;
      if (!historyOriginOK(req) || !safeEqual(req.headers['x-csrf-token'] ?? '', session.csrf))
        return fail(res, 403, 'Jeton de sécurité invalide.'), true;
    }

    const userKey = `tools:${cfg.user || 'admin'}`;
    const data = getHistory();
    const entries = data.users[userKey] ?? (data.users[userKey] = {});

    if (p === '/api/video-history' && method === 'GET') {
      const videos = [];
      for (const [id, progress] of Object.entries(entries)) {
        const e = await lib.get(id);
        if (e && allowed(req, e)) videos.push({
          id, title: e.title, duration: e.duration,
          poster: e.poster ? `/media/${id}/poster.jpg` : null,
          position: progress.position, updatedAt: progress.updatedAt,
          completed: !!progress.completed
        });
      }
      videos.sort((a, b) => b.updatedAt - a.updatedAt);
      return json(res, 200, { ok: true, history: videos }), true;
    }

    const match = /^\/api\/video-history\/([\w-]{16})$/.exec(p);
    if (!match || !isVideoId(match[1])) return fail(res, 404, 'Introuvable.'), true;
    const id = match[1];

    if (method === 'DELETE') {
      delete entries[id];
      saveHistory();
      return json(res, 200, { ok: true }), true;
    }

    if (method !== 'POST') return fail(res, 405, 'Méthode refusée.'), true;
    let body;
    try { body = await readJson(req, 8192); }
    catch { return fail(res, 400, 'Requête invalide.'), true; }

    const e = await lib.get(id);
    if (!e || !allowed(req, e)) return fail(res, 404, 'Vidéo introuvable.'), true;

    const position = Number(body.position);
    const duration = Number(body.duration || e.duration || 0);
    if (!Number.isFinite(position) || position < 0 || !Number.isFinite(duration) || duration < 0)
      return fail(res, 400, 'Position invalide.'), true;

    const pos = duration > 0 ? Math.min(position, duration) : position;
    entries[id] = {
      position: pos,
      duration,
      completed: duration > 0 && pos >= duration - 20,
      updatedAt: Date.now()
    };

    const ranked = Object.entries(entries).sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    for (const [oldId] of ranked.slice(250)) delete entries[oldId];

    saveHistory();
    return json(res, 200, { ok: true, completed: entries[id].completed }), true;
  };

  const torrent = createTorrentModule({ store, jm, cfg, fail, errOf, sessionOf, lib });
  return {
    async api(req, res, u, p, method, ctx) {
      if (p === '/api/video-history' || p.startsWith('/api/video-history/'))
        return historyApi(req, res, p, method);
      if (await torrent.api(req, res, u, p, method, ctx)) return true;
      if (p === '/api/videos' && method === 'GET') return json(res, 200, { ok: true, videos: (await lib.list()).map(e => adminView(req, e)), embedOrigins }), true;
      const m = /^\/api\/videos\/([\w-]{16})(?:\/(subtitles(?:\/([\w.-]+))?|embed))?$/.exec(p); if (!m) return false;
      const e = await lib.get(m[1]); if (!e) return fail(res, 404, 'Vidéo introuvable.'), true;
      try {
        if (!m[2] && method === 'GET') return json(res, 200, { ok: true, video: adminView(req, e) }), true;
        if (!m[2] && method === 'PATCH') { const b = await readJson(req, 8192); const n = await lib.update(e.id, b); return json(res, 200, { ok: true, video: adminView(req, n) }), true; }
        if (!m[2] && method === 'DELETE') { await lib.remove(e.id); return json(res, 200, { ok: true }), true; }
        if (m[2] === 'embed' && method === 'POST') { const b = await readJson(req, 4096); return json(res, 200, { ok: true, iframe: iframeCode(req, e, { width: Math.min(4000, Math.max(100, parseInt(b.width, 10) || 640)), height: Math.min(4000, Math.max(60, parseInt(b.height, 10) || 360)), autoplay: !!b.autoplay, muted: !!b.muted, loop: !!b.loop, controls: b.controls !== false, color: /^#?[0-9a-fA-F]{3,8}$/.test(b.color ?? '') ? b.color : undefined, t: Math.max(0, parseInt(b.t, 10) || 0) || undefined, speed: Number(b.speed) || 1 }) }), true; }
        if (m[2] === 'subtitles' && method === 'POST') { const b = await readJson(req, 3 * 1024 * 1024); const up = jm.uploads.get(String(b.upload ?? '')); let text; let name; if (up?.done) { if (up.size > 2 * 1024 * 1024) return fail(res, 413, 'Fichier trop gros (2 Mo max).'), true; text = fs.readFileSync(up.path); name = up.name; jm.removeUpload(up.id); } else if (typeof b.text === 'string') { text = Buffer.from(b.text); name = b.name ?? 'sub.srt'; } else return fail(res, 400, 'Fichier manquant.'), true;
          const n = await lib.addSubtitle(e.id, { name, lang: b.lang, label: b.label, text }); return json(res, 200, { ok: true, video: adminView(req, n) }), true; }
        if (m[3] && method === 'DELETE') { const n = await lib.removeSubtitle(e.id, m[3]); return json(res, 200, { ok: true, video: adminView(req, n) }), true; }
      } catch (er) { errOf(res, er); return true; }
      return false;
    },
    async pub(req, res, u) {
      const p = u.pathname; if (ASSETS[p] && (req.method === 'GET' || req.method === 'HEAD')) { const [f, t] = ASSETS[p]; const body = fs.readFileSync(path.join(PUB, f)); res.writeHead(200, { 'Content-Type': t, 'Content-Length': body.length, 'Cache-Control': 'public, max-age=300', ...SECURITY_HEADERS, 'Cross-Origin-Resource-Policy': 'cross-origin' }); res.end(req.method === 'HEAD' ? undefined : body); return true; }
      const m = /^\/(v|embed)\/([\w-]{16})$/.exec(p) ?? null; const mm = /^\/media\/([\w-]{16})\/(video|poster\.jpg|sub\/(\d{1,2})\.vtt|hls\/(?:index\.m3u8|s\d{5}\.ts))$/.exec(p);
      if (!m && !mm) return false; if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, SECURITY_HEADERS); res.end(); return true; }
      const ip = ipOf(req); if (hits.blocked(ip)) { res.writeHead(429, { 'Retry-After': '60', ...SECURITY_HEADERS }); res.end('Trop de requêtes.'); return true; } hits.fail(ip);
      const id = (m ?? mm)[m ? 2 : 1]; if (!isVideoId(id)) return nf(res); const e = await lib.get(id).catch(() => null); if (!allowed(req, e)) return nf(res);
      if (m) { if (m[1] === 'v' || m[1] === 'embed') { lib.view(id); const body = page(e, m[1] === 'embed'); res.writeHead(200, clean({ 'Content-Type': 'text/html; charset=utf-8', ...pageHdr(m[1] === 'embed') })); res.end(req.method === 'HEAD' ? undefined : body); return true; } }
      const what = mm[2]; const dir = `saved/videos/${id}`;
      const cross = { 'Cross-Origin-Resource-Policy': 'cross-origin' };
      if (what === 'poster.jpg') { if (!e.poster) return nf(res); await streamStore(req, res, store, `${dir}/${e.poster}`, { name: 'poster.jpg', inline: true, type: 'image/jpeg', cache: 'public, max-age=3600', corp: 'cross-origin' }); return true; }
      if (what.startsWith('sub/')) { const s = e.subs[Number(mm[3])]; if (!s) return nf(res); await streamStore(req, res, store, `${dir}/${cleanRel(`${dir}/${s.file}`).split('/').pop()}`, { name: s.file, inline: true, type: 'text/vtt; charset=utf-8', cache: 'public, max-age=3600', corp: 'cross-origin', extraHeaders: cross }); return true; }
      if (what.startsWith('hls/')) { if (!e.hls) return nf(res); } // même contrôle d'accès, mêmes limites de flux que le MP4
      // flux vidéo : limites de connexions simultanées
      if (streams >= maxStreams || (perIp.get(ip) ?? 0) >= maxPerIp) { res.writeHead(503, { 'Retry-After': '5', ...SECURITY_HEADERS }); res.end('Serveur occupé, réessaie dans un instant.'); return true; }
      streams++; perIp.set(ip, (perIp.get(ip) ?? 0) + 1); let freed = false; const free = () => { if (freed) return; freed = true; streams--; const n = (perIp.get(ip) ?? 1) - 1; if (n <= 0) perIp.delete(ip); else perIp.set(ip, n); }; res.on('close', free);
      try { const isH = what.startsWith('hls/'); const hf = isH ? what.slice(4) : ''; await streamStore(req, res, store, isH ? `${dir}/hls/${hf}` : `${dir}/${e.file}`, { name: isH ? hf : `${(e.title || 'video').replace(/[^\w .-]/g, '_').slice(0, 80)}.${e.ext}`, inline: true, type: isH ? (hf.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t') : e.mime, cache: what.startsWith('hls/') ? 'private, max-age=60' : 'private, max-age=0', corp: 'cross-origin', extraHeaders: cross }); } finally { free(); }
      return true;
    },
    busy: () => streams > 0 || torrent.busy(), stop() { lib.stop(); torrent.stop(); }, _lib: lib, _torrent: torrent,
  };
}
export const moduleFactories = [createVideoModule];
