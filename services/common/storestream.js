// services/common/storestream.js — envoie un fichier du Store (ASUS ou local) au navigateur, avec Range (lecture vidéo, reprise de téléchargement).
// Jamais de chemin interne ni d'adresse ASUS dans les en-têtes ou les erreurs.
import { SECURITY_HEADERS } from './http.js';
import { pipeline } from 'node:stream/promises';

const hdrName = (name) => `filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`;
export function parseRange(h, size) {
  if (!h) return { start: 0, end: size - 1, partial: false };
  const r = /^bytes=(\d*)-(\d*)$/.exec(h); if (!r || (r[1] === '' && r[2] === '')) return { bad: true };
  let start, end = size - 1;
  if (r[1] === '') { start = Math.max(0, size - Number(r[2])); } else { start = Number(r[1]); if (r[2] !== '') end = Math.min(end, Number(r[2])); }
  if (start > end || start >= size) return { bad: true }; return { start, end, partial: true };
}
/** opts: {name, inline, type, size?, cache, extraHeaders} */
export async function streamStore(req, res, store, rel, opts = {}) {
  const fail = (code, msg) => { if (!res.headersSent) { res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS, 'Cache-Control': 'no-store' }); } res.end(msg); };
  let size = opts.size; try { if (size == null) { const st = await store.stat(rel); if (!st.exists) return fail(404, 'Introuvable.'); size = st.size; } } catch { return fail(502, 'Stockage indisponible.'); }
  const rg = parseRange(req.headers.range, size);
  if (rg.bad) { res.writeHead(416, { 'Content-Range': `bytes */${size}`, ...SECURITY_HEADERS }); return res.end(); }
  const h = { 'Content-Type': opts.type ?? 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Disposition': `${opts.inline ? 'inline' : 'attachment'}; ${hdrName(opts.name ?? 'fichier')}`, ...SECURITY_HEADERS, 'Cache-Control': opts.cache ?? 'no-store', ...(opts.extraHeaders ?? {}) };
  if (opts.inline) { h['Cross-Origin-Resource-Policy'] = opts.corp ?? 'same-origin'; delete h['X-Frame-Options']; }
  h['Content-Length'] = String(size === 0 ? 0 : rg.end - rg.start + 1); if (rg.partial) h['Content-Range'] = `bytes ${rg.start}-${rg.end}/${size}`;
  if (size === 0 || req.method === 'HEAD') { res.writeHead(rg.partial ? 206 : 200, h); return res.end(); }
  const ac = new AbortController(); res.on('close', () => ac.abort());
  let r; try { r = await store.read(rel, rg.partial ? { start: rg.start, end: rg.end, signal: ac.signal } : { signal: ac.signal }); } catch { return fail(502, 'Stockage indisponible.'); }
  if (r.status === 416) { res.writeHead(416, { 'Content-Range': `bytes */${r.size}`, ...SECURITY_HEADERS }); return res.end(); }
  res.writeHead(rg.partial ? 206 : 200, h);
  return pipeline(r.body, res).catch(() => { try { r.body.destroy(); } catch { /* ok */ } });
}
