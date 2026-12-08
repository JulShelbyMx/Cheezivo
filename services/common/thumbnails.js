// services/common/thumbnails.js — miniatures YouTube : toutes les tailles disponibles, lives compris, vidéos à limite d'âge comprises.
// Les miniatures sont servies par le CDN public i.ytimg.com (pas de connexion requise, même pour une vidéo à limite d'âge ou un direct) :
// on commence donc par là (rapide, sans yt-dlp, sans cookies). Une vidéo PRIVÉE ou supprimée n'a pas de miniature publique : on l'explique,
// on ne contourne rien. Seul l'hôte i.ytimg.com est contacté (pas de redirection suivie) → aucun risque de SSRF.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { safeName } from './safe.js';

const HOST = 'https://i.ytimg.com';
const STATIC = [['maxresdefault', 'maxres'], ['sddefault', 'sd'], ['hqdefault', 'hq'], ['mqdefault', 'mq'], ['default', 'default']];
const LIVE = [['maxresdefault_live', 'live-maxres'], ['sddefault_live', 'live-sd'], ['hqdefault_live', 'live-hq'], ['mqdefault_live', 'live-mq'], ['default_live', 'live-default']];
const MAX_BYTES = 6 * 1024 * 1024;

/** Identifiant (11 caractères) d'une vidéo YouTube d'après son lien — watch, youtu.be, shorts, live, embed, m. — ou d'un identifiant seul. */
export function youtubeVideoId(input) {
  const s = String(input ?? '').trim(); if (/^[\w-]{11}$/.test(s)) return s;
  let u; try { u = new URL(s); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  if (host === 'youtu.be') return /^[\w-]{11}$/.test(u.pathname.slice(1, 12)) ? u.pathname.slice(1, 12) : null;
  if (host !== 'youtube.com' && host !== 'youtube-nocookie.com') return null;
  const v = u.searchParams.get('v'); if (v && /^[\w-]{11}$/.test(v)) return v;
  const m = /^\/(?:shorts|live|embed|v)\/([\w-]{11})/.exec(u.pathname); return m ? m[1] : null;
}

/** Dimensions d'un JPEG (lecture de l'en-tête SOF) ou d'un WebP simple ; null si illisible. */
export function imageSize(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8) { let i = 2; while (i + 9 < buf.length) { if (buf[i] !== 0xff) { i++; continue; } const m = buf[i + 1]; if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }; i += 2 + buf.readUInt16BE(i + 2); } return null; }
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') { const t = buf.toString('latin1', 12, 16); if (t === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }; if (t === 'VP8L') { const b = buf.readUInt32LE(21); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; } if (t === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }; }
  return null;
}

async function getImage(url, { fetchImpl = fetch, signal } = {}) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15_000); signal?.addEventListener('abort', () => ctl.abort(), { once: true });
  try {
    const res = await fetchImpl(url, { redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; Cheezivo/1.0)' } });
    if (res.status !== 200) { await res.arrayBuffer().catch(() => {}); return null; }
    if (!/^image\//i.test(res.headers.get('content-type') ?? '')) return null;
    const chunks = []; let n = 0; for await (const c of res.body) { n += c.length; if (n > MAX_BYTES) return null; chunks.push(c); }
    return Buffer.concat(chunks);
  } catch { return null; } finally { clearTimeout(t); }
}

/**
 * @param {object} o { url, outDir, format:'jpg'|'webp'|'png', all:boolean, base?, fetchImpl?, probe?:()=>Promise<{ok,errCode,title,isLive}>, signal }
 * @returns {{ok:boolean, files:Array<{name,path,size,width,height,label,live:boolean}>, title?, isLive?, errCode?}}
 */
export async function fetchYoutubeThumbnails({ url, outDir, format = 'jpg', all = false, base = process.env.YT_THUMB_BASE || HOST, fetchImpl, probe, signal } = {}) {
  const id = youtubeVideoId(url); if (!id) return { ok: false, files: [], errCode: 'unsupported' };
  const webp = format === 'webp'; const url_ = (name) => (webp ? `${base}/vi_webp/${id}/${name}.webp` : `${base}/vi/${id}/${name}.jpg`);
  fs.mkdirSync(outDir, { recursive: true }); const found = [];
  const attempt = async (list, live) => { for (const [name, label] of list) {
      if (signal?.aborted) return; const buf = await getImage(url_(name), { fetchImpl, signal }); if (!buf || buf.length < 1500) continue;
      const dim = imageSize(buf); if (dim && name !== 'default' && !name.startsWith('default_') && dim.width <= 130) continue;           // petit gris de remplacement renvoyé quand la grande taille n'existe pas
      if (found.some(f => f.buf.equals(buf))) continue;                                                                                // même image que la taille précédente
      found.push({ buf, label, live, ...(dim ?? {}) }); if (!all) return; } };
  await attempt(STATIC, false);
  if (all || !found.length) await attempt(LIVE, true);                           // direct en cours : miniature « live » (image du flux, mise à jour régulièrement)
  let meta = {}; if (probe) { try { meta = await probe() ?? {}; } catch { meta = {}; } }
  if (!found.length) {
    const code = ['private', 'age', 'members_only', 'geo', 'not_found', 'live_not_ended'].includes(meta.errCode) ? meta.errCode : 'not_found';
    return { ok: false, files: [], errCode: meta.errCode === 'age' ? 'age_thumb' : code };
  }
  const files = []; const stem = safeName(`${meta.title ? meta.title.slice(0, 80) + ' ' : ''}[${id}]`);
  for (const f of found) {
    const ext = webp ? 'webp' : 'jpg'; const name = `${stem} ${f.label}.${ext}`; const p = path.join(outDir, name); fs.writeFileSync(p, f.buf); let finalPath = p, finalName = name;
    if (format === 'png') { const png = p.replace(/\.jpg$/, '.png'); const r = spawnSync('convert', [`JPEG:${p}`, `PNG:${png}`], { timeout: 30_000 }); if (r.status === 0 && fs.existsSync(png)) { fs.rmSync(p); finalPath = png; finalName = path.basename(png); } }
    files.push({ name: finalName, path: finalPath, size: fs.statSync(finalPath).size, width: f.width ?? null, height: f.height ?? null, label: f.label, live: f.live });
  }
  return { ok: true, files, title: meta.title, isLive: meta.isLive ?? files.some(f => f.live) };
}
