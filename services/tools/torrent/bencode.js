// services/tools/torrent/bencode.js — lecture/écriture bencode + empreinte (infohash). Aucune dépendance. Limites strictes (fichier .torrent ≤ 5 Mo, profondeur ≤ 32).
import crypto from 'node:crypto';
export class BencodeError extends Error {}
export function decode(buf, { onInfo } = {}) {
  let i = 0; const MAX_DEPTH = 32;
  const err = (m) => { throw new BencodeError(m); };
  function val(d) {
    if (d > MAX_DEPTH) err('trop profond'); const c = buf[i]; if (c === undefined) err('fin inattendue');
    if (c === 0x69) { const e = buf.indexOf(0x65, i); if (e < 0) err('entier non terminé'); const t = buf.toString('latin1', i + 1, e); if (!/^-?\d{1,18}$/.test(t)) err('entier invalide'); i = e + 1; return Number(t); }
    if (c === 0x6c) { i++; const a = []; while (buf[i] !== 0x65) { if (i >= buf.length) err('liste non terminée'); a.push(val(d + 1)); if (a.length > 200000) err('liste trop grande'); } i++; return a; }
    if (c === 0x64) { i++; const o = {}; while (buf[i] !== 0x65) { if (i >= buf.length) err('dictionnaire non terminé'); const k = str(); const start = i; const v = val(d + 1); if (d === 0 && k === 'info' && onInfo) onInfo(buf.subarray(start, i)); o[k] = v; } i++; return o; }
    if (c >= 0x30 && c <= 0x39) return bytes(); err('octet inattendu');
  }
  function bytes() { const col = buf.indexOf(0x3a, i); if (col < 0 || col - i > 12) err('longueur invalide'); const n = Number(buf.toString('latin1', i, col)); if (!Number.isInteger(n) || n < 0 || col + 1 + n > buf.length) err('chaîne trop longue'); const b = buf.subarray(col + 1, col + 1 + n); i = col + 1 + n; return b; }
  const str = () => bytes().toString('utf8');
  const v = val(0); if (i !== buf.length) err('données en trop'); return v;
}
export function encode(x) {
  if (Buffer.isBuffer(x)) return Buffer.concat([Buffer.from(`${x.length}:`), x]); if (typeof x === 'string') return encode(Buffer.from(x)); if (typeof x === 'number') return Buffer.from(`i${x}e`);
  if (Array.isArray(x)) return Buffer.concat([Buffer.from('l'), ...x.map(encode), Buffer.from('e')]);
  return Buffer.concat([Buffer.from('d'), ...Object.keys(x).sort().flatMap(k => [encode(k), encode(x[k])]), Buffer.from('e')]);
}
const VIDEO_EXT = /\.(mkv|mp4|m4v|webm|avi|mov|ts|m2ts|mts|wmv|flv|mpg|mpeg|ogv)$/i;
const s = (b) => (Buffer.isBuffer(b) ? b.toString('utf8') : String(b ?? ''));
/** Analyse un .torrent : infohash v1, nom, fichiers (index 1-based comme aria2), trackers. */
export function parseTorrent(buf) {
  if (!Buffer.isBuffer(buf) || buf.length > 5 * 1024 * 1024 || buf.length < 20) throw new BencodeError('fichier .torrent invalide ou trop gros');
  let raw; const t = decode(buf, { onInfo: (b) => { raw = b; } }); const info = t.info; if (!info || typeof info !== 'object' || !raw) throw new BencodeError('pas de section « info »');
  if (!info.pieces && info['meta version'] === 2) throw new BencodeError('torrent BitTorrent v2 seul : non pris en charge (utilise un torrent v1 ou hybride)');
  if (!Buffer.isBuffer(info.pieces) || info.pieces.length % 20 !== 0 || !info['piece length']) throw new BencodeError('torrent invalide');
  const name = s(info['name.utf-8'] ?? info.name).replace(/[\u0000-\u001f]/g, '').slice(0, 200) || 'torrent';
  const files = []; if (Array.isArray(info.files)) { let n = 1; for (const f of info.files) { const parts = (f['path.utf-8'] ?? f.path ?? []).map(s); if (!parts.length || parts.some(p => p === '..' || p.includes('/') || p === '')) throw new BencodeError('chemin de fichier dangereux dans le torrent'); if (f.attr && s(f.attr).includes('p')) { n++; continue; } files.push({ index: n++, path: [name, ...parts].join('/'), size: f.length }); if (files.length > 20000) throw new BencodeError('trop de fichiers'); } }
  else files.push({ index: 1, path: name, size: info.length });
  if (files.some(f => !Number.isSafeInteger(f.size) || f.size < 0)) throw new BencodeError('taille invalide');
  for (const f of files) f.video = VIDEO_EXT.test(f.path);
  const trackers = [t.announce, ...(t['announce-list'] ?? []).flat()].filter(Boolean).map(s).filter(u => /^(udp|https?):\/\//i.test(u)).slice(0, 20);
  return { infohash: crypto.createHash('sha1').update(raw).digest('hex'), name, files, total: files.reduce((a, f) => a + f.size, 0), pieceLength: info['piece length'], trackers };
}
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export function b32ToHex(t) { let bits = ''; for (const c of t.toUpperCase()) { const v = B32.indexOf(c); if (v < 0) return null; bits += v.toString(2).padStart(5, '0'); } let hex = ''; for (let k = 0; k + 4 <= bits.length && hex.length < 40; k += 4) hex += parseInt(bits.slice(k, k + 4), 2).toString(16); return hex.length === 40 ? hex : null; }
/** magnet / infohash nu → { infohash, magnet, trackers } ; rien d'autre n'est accepté. */
export function parseMagnet(input) {
  const x = String(input).trim(); let hash = null; let trackers = []; let dn = '';
  if (/^[0-9a-fA-F]{40}$/.test(x)) hash = x.toLowerCase(); else if (/^[A-Za-z2-7]{32}$/.test(x)) hash = b32ToHex(x);
  else if (/^magnet:\?/i.test(x) && x.length < 4000) { let u; try { u = new URL(x); } catch { return null; } const xt = u.searchParams.getAll('xt').find(v => /^urn:btih:/i.test(v)); if (!xt) return null; const h = xt.slice(9); hash = /^[0-9a-fA-F]{40}$/.test(h) ? h.toLowerCase() : /^[A-Za-z2-7]{32}$/.test(h) ? b32ToHex(h) : null; trackers = u.searchParams.getAll('tr').filter(t => /^(udp|https?):\/\/[^\s]{3,300}$/i.test(t)).slice(0, 10); dn = (u.searchParams.get('dn') ?? '').slice(0, 150); }
  if (!hash) return null; return { infohash: hash, trackers, name: dn, magnet: `magnet:?xt=urn:btih:${hash}${trackers.map(t => `&tr=${encodeURIComponent(t)}`).join('')}` };
}
