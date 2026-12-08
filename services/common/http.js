// services/common/http.js — petites briques HTTP partagées (aucune dépendance).
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export function json(res, code, obj, extra = {}) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store', ...SECURITY_HEADERS, ...extra });
  res.end(b);
}
export function readJson(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const c = [];
    req.on('data', d => { n += d.length; if (n > max) { reject(Object.assign(new Error('too_large'), { status: 413 })); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch { reject(Object.assign(new Error('invalid_json'), { status: 400 })); } });
    req.on('error', reject);
  });
}
/** Envoie un fichier en téléchargement (toujours « attachment », jamais interprété par le navigateur), avec Range. */
export async function sendFile(req, res, abs, { name = path.basename(abs) } = {}) {
  let st; try { st = fs.statSync(abs); } catch { return json(res, 404, { ok: false, error: 'not_found' }); }
  if (!st.isFile()) return json(res, 404, { ok: false, error: 'not_found' });
  let start = 0, end = st.size - 1, code = 200;
  const hdr = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`, ...SECURITY_HEADERS, 'Cache-Control': 'no-store' };
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (r) {
    if (r[1] === '' && r[2] !== '') start = Math.max(0, st.size - Number(r[2])); else { start = Number(r[1]); if (r[2] !== '') end = Math.min(end, Number(r[2])); }
    if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
    code = 206; hdr['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  hdr['Content-Length'] = String(st.size === 0 ? 0 : end - start + 1); res.writeHead(code, hdr);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  return pipeline(fs.createReadStream(abs, { start, end }), res).catch(() => {});
}
