// services/tools/transfer.js — Livrable 2 : liens de téléchargement temporaires (aléatoires, expiration, mot de passe, compteur) + presse-papiers serveur.
// Les liens sont publics MAIS séparés de l'interface : /d/<jeton> ne donne accès qu'à UN fichier choisi, jamais au stockage ni à l'agent ASUS.
// Le jeton n'est stocké que sous forme d'empreinte SHA-256 (un vol du fichier de liens ne permet pas de reconstruire les URL).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { json, readJson, SECURITY_HEADERS } from '../common/http.js';
import { randomToken, hashPassword, verifyPassword, FailLimiter } from '../common/auth.js';
import { streamStore } from '../common/storestream.js';
import { humanBytes } from '../common/safe.js';
import { cleanRel } from './store.js';
import { run } from './exec.js';

const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE_HDR = { ...SECURITY_HEADERS, 'Content-Security-Policy': "default-src 'none'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'", 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' };

export function createTransfer({ store, dataDir, publicBase = '', maxLinks = 200, maxHours = 24 * 30, rateMax = 20, uploads = null, clipFileMax = 100 * 1048576, clipFilesMax = 20, clipTotalMax = 500 * 1048576 }) {
  const file = path.join(dataDir, 'links.json'); const clipFile = path.join(dataDir, 'clipboard.json');
  let links = {}; try { links = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* aucun */ }
  let clip = []; try { clip = JSON.parse(fs.readFileSync(clipFile, 'utf8')); } catch { /* aucun */ }
  const save = () => { try { fs.writeFileSync(file, JSON.stringify(links), { mode: 0o600 }); } catch { /* ok */ } };
  let clipVersion = Date.now(); const streams = new Set();
  const notify = () => { clipVersion++; for (const r of streams) { try { r.write(`event: change\ndata: ${JSON.stringify({ v: clipVersion })}\n\n`); } catch { streams.delete(r); } } };
  // Fichiers/images du presse-papiers : stockés sur l'ASUS (incoming/presse-papiers/<id>/), jamais gardés sur Oracle ; supprimés avec l'élément (expiration, suppression, « Vider »).
  const CLIP_DIR = 'incoming/presse-papiers'; let knownDirs = new Set(clip.filter(x => x.kind === 'file').map(x => x.dir));
  const IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };   // seules ces images s'affichent « en ligne » (jamais SVG/HTML)
  const reapFiles = () => { const live = new Set(clip.filter(x => x.kind === 'file').map(x => x.dir)); for (const d of knownDirs) if (!live.has(d)) store.remove(d, { recursive: true }).catch(() => {}); knownDirs = live; };
  const saveClip = () => { reapFiles(); try { fs.writeFileSync(clipFile, JSON.stringify(clip), { mode: 0o600 }); } catch { /* ok */ } notify(); };   // chaque modification prévient les autres appareils connectés
  const limiter = new FailLimiter({ max: 8, windowMs: 10 * 60_000, blockMs: 15 * 60_000 }); const hitLimiter = new FailLimiter({ max: rateMax * 6, windowMs: 60_000, blockMs: 60_000 });
  const live = (l) => l && l.exp > Date.now() && (!l.maxDl || l.dl < l.maxDl);
  const sweep = () => { const n = Date.now(); let ch = false; for (const [k, l] of Object.entries(links)) if (l.exp < n - 86400e3) { delete links[k]; ch = true; } if (ch) save(); const c = clip.length; clip = clip.filter(x => x.pin || x.exp > n); if (clip.length !== c) saveClip(); };
  const orphans = async () => { try { const l = await store.list(CLIP_DIR); for (const e of l) if (e.type === 'dir' && !knownDirs.has(`${CLIP_DIR}/${e.name}`)) await store.remove(`${CLIP_DIR}/${e.name}`, { recursive: true }); } catch { /* dossier absent ou ASUS éteint : sans importance */ } };
  const timer = setInterval(() => { sweep(); orphans(); }, 3600e3); timer.unref(); sweep(); setTimeout(orphans, 5000).unref();
  const view = (id, l) => ({ id, name: l.name, rel: l.rel, size: l.size, exp: l.exp, created: l.created, dl: l.dl, maxDl: l.maxDl, password: !!l.pw, active: live(l) });

  async function qrPng(text, size = 8) { const dir = path.join(dataDir, 'tmp'); fs.mkdirSync(dir, { recursive: true }); const f = path.join(dir, `qr-${crypto.randomBytes(5).toString('hex')}.png`); try { const r = await run('qrencode', ['-o', f, '-t', 'PNG', '-s', String(size), '-m', '2', '--', text], { timeoutMs: 10_000, nice: false }); if (r.code !== 0) return null; return fs.readFileSync(f); } finally { fs.rmSync(f, { force: true }); } }

  const absUrl = (req, t, cfgBase) => `${cfgBase || (`${req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'}://${req.headers.host}`)}/d/${t}`;

  return {
    // ── API connectée (CSRF déjà vérifié par le serveur) ──
    async api(req, res, u, p, method, ctx) {
      if (p === '/api/links' && method === 'GET') return json(res, 200, { ok: true, links: Object.entries(links).sort((a, b) => b[1].created - a[1].created).map(([k, l]) => view(k.slice(0, 10), l)) }), true;
      if (p === '/api/links' && method === 'POST') {
        let b; try { b = await readJson(req, 8192); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; }
        let rel; try { rel = cleanRel(b.rel); } catch { return ctx.fail(res, 400, 'Chemin invalide.'), true; }
        const st = await store.stat(rel).catch(() => null); if (!st?.exists) return ctx.fail(res, 404, 'Fichier introuvable (les dossiers ne sont pas partageables : crée un ZIP).'), true;
        if (Object.values(links).filter(live).length >= maxLinks) return ctx.fail(res, 429, 'Trop de liens actifs : supprime les anciens.'), true;
        const hours = Math.min(maxHours, Math.max(0.1, Number(b.hours) || 24)); const maxDl = Math.min(1000, Math.max(0, parseInt(b.maxDownloads, 10) || 0)); const pw = String(b.password ?? ''); if (pw.length > 100) return ctx.fail(res, 400, 'Mot de passe trop long.'), true;
        const token = randomToken(32); links[sha(token)] = { rel, name: path.basename(rel), size: st.size, created: Date.now(), exp: Date.now() + hours * 3600e3, dl: 0, maxDl, pw: pw ? hashPassword(pw) : null }; save();
        const url = absUrl(req, token, publicBase); return json(res, 200, { ok: true, url, token, link: view(sha(token).slice(0, 10), links[sha(token)]) }), true;
      }
      const lm = /^\/api\/links\/([a-f0-9]{10})$/.exec(p); if (lm && method === 'DELETE') { const k = Object.keys(links).find(x => x.startsWith(lm[1])); if (k) { delete links[k]; save(); } return json(res, 200, { ok: !!k }), true; }
      if (p === '/api/qr' && method === 'POST') { let b; try { b = await readJson(req, 4096); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; } const t = String(b.text ?? '').slice(0, 1500); if (!t) return ctx.fail(res, 400, 'Texte manquant.'), true; const png = await qrPng(t); if (!png) return ctx.fail(res, 503, 'QR indisponible (qrencode non installé).'), true; res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, ...SECURITY_HEADERS, 'Cache-Control': 'no-store' }); return res.end(png), true; }
      // ── presse-papiers (texte, via le serveur) ──
      if (p === '/api/clipboard' && method === 'GET') return json(res, 200, { ok: true, version: clipVersion, items: clip.map(({ id, text, at, exp, device, pin, kind, name, size, mime }) => ({ id, kind: kind ?? 'text', text: text ?? '', name, size, image: !!(mime && mime.startsWith('image/')), at, exp: pin ? null : exp, device, pin: !!pin })).sort((a, b) => (b.pin - a.pin) || (b.at - a.at)) }), true;
      // Synchronisation en direct entre appareils : flux SSE (Server-Sent Events). Se ferme tout seul après 8 min (le navigateur se reconnecte) pour ne pas empêcher l'arrêt au repos.
      if (p === '/api/clipboard/stream' && method === 'GET') {
        if (streams.size >= 20) return ctx.fail(res, 429, 'Trop d\'appareils connectés.'), true;
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS }); res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ v: clipVersion })}\n\n`);
        streams.add(res); const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { /* fermé */ } }, 20_000); const end = setTimeout(() => { try { res.end(); } catch { /* */ } }, 8 * 60_000);
        const done = () => { clearInterval(ka); clearTimeout(end); streams.delete(res); }; req.on('close', done); res.on('close', done); return true;
      }
      if (p === '/api/clipboard/file' && method === 'POST') {
        if (!uploads) return ctx.fail(res, 501, 'Fichiers indisponibles.'), true; let b; try { b = await readJson(req, 4096); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; }
        let up; try { up = uploads.take(String(b.upload ?? '')); } catch (e) { return ctx.fail(res, e.status ?? 400, e.message), true; }
        const files = clip.filter(x => x.kind === 'file'); if (up.size > clipFileMax) return ctx.fail(res, 413, `Fichier trop gros pour le presse-papiers (${humanBytes(clipFileMax)} max).`), true; if (files.length >= clipFilesMax) return ctx.fail(res, 429, `Déjà ${clipFilesMax} fichiers dans le presse-papiers : supprime-en d'abord.`), true; if (files.reduce((t, x) => t + x.size, 0) + up.size > clipTotalMax) return ctx.fail(res, 413, `Presse-papiers plein (${humanBytes(clipTotalMax)} au total).`), true;
        const id = crypto.randomBytes(5).toString('hex'); const dir = `${CLIP_DIR}/${id}`; const rel = cleanRel(`${dir}/${up.name}`); try { await store.push(up.path, rel, { overwrite: false }); } catch (e) { return ctx.fail(res, e.status ?? 502, `Envoi vers le stockage impossible : ${e.message}`), true; }
        uploads.remove(up.id); const ext = path.extname(up.name).slice(1).toLowerCase(); const hours = Math.min(72, Math.max(0.1, Number(b.hours) || 24));
        clip.push({ id, kind: 'file', name: up.name, size: up.size, mime: IMG[ext] ?? 'application/octet-stream', dir, rel, at: Date.now(), exp: Date.now() + hours * 3600e3, device: String(b.device ?? '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 40), pin: b.pin === true }); saveClip(); return json(res, 200, { ok: true, id }), true;
      }
      { const fm = /^\/api\/clipboard\/([a-f0-9]{10})\/file$/.exec(p); if (fm && (method === 'GET' || method === 'HEAD')) { const it = clip.find(x => x.id === fm[1] && x.kind === 'file'); if (!it) return ctx.fail(res, 404, 'Introuvable.'), true; const inline = u.searchParams.get('inline') === '1' && IMG[path.extname(it.name).slice(1).toLowerCase()]; await streamStore(req, res, store, it.rel, { name: it.name, inline: !!inline, type: inline ? it.mime : 'application/octet-stream', size: it.size, corp: 'same-origin' }); return true; } }
      if (p === '/api/clipboard' && method === 'POST') { let b; try { b = await readJson(req, 80 * 1024); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; } const text = String(b.text ?? ''); if (!text) return ctx.fail(res, 400, 'Texte vide.'), true; if (text.length > 64 * 1024) return ctx.fail(res, 413, 'Texte trop long (64 Ko max).'), true;
        const hours = Math.min(72, Math.max(0.1, Number(b.hours) || 24)); const it = { id: crypto.randomBytes(5).toString('hex'), text, at: Date.now(), exp: Date.now() + hours * 3600e3, device: String(b.device ?? '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 40), pin: b.pin === true };
        clip.push(it); if (clip.length > 50) { const keep = clip.filter(x => x.pin); const rest = clip.filter(x => !x.pin).slice(-(50 - keep.length)); clip = [...keep, ...rest].sort((a, b) => a.at - b.at); } saveClip(); return json(res, 200, { ok: true, id: it.id, version: clipVersion }), true; }
      const pm = /^\/api\/clipboard\/([a-f0-9]{10})$/.exec(p); if (pm && method === 'PATCH') { let b; try { b = await readJson(req, 2048); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; } const it = clip.find(x => x.id === pm[1]); if (!it) return ctx.fail(res, 404, 'Introuvable.'), true; if (typeof b.pin === 'boolean') it.pin = b.pin; saveClip(); return json(res, 200, { ok: true }), true; }
      const cm = /^\/api\/clipboard\/([a-f0-9]{10})$/.exec(p); if (cm && method === 'DELETE') { clip = clip.filter(x => x.id !== cm[1]); saveClip(); return json(res, 200, { ok: true }), true; }
      if (p === '/api/clipboard' && method === 'DELETE') { clip = clip.filter(x => x.pin); saveClip(); return json(res, 200, { ok: true }), true; }
      return false;
    },
    // ── publique : /d/<jeton> (page) et /d/<jeton>/get (fichier) ──
    async pub(req, res, u) {
      const m = /^\/d\/([\w-]{20,64})(\/get)?$/.exec(u.pathname); if (!m) return false;
      const ip = (req.socket.remoteAddress ?? '?'); const ipx = process.env.TOOLS_TRUST_PROXY === '1' ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() || ip : ip;
      const notFound = () => { res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', ...PAGE_HDR }); res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/public.css"><main class="card"><h1>Lien introuvable</h1><p>Ce lien n\'existe pas, a expiré ou a atteint sa limite de téléchargements.</p></main>'); return true; };
      if (hitLimiter.blocked(ipx)) { res.writeHead(429, { 'Retry-After': '60', ...PAGE_HDR }); res.end('Trop de requêtes.'); return true; } hitLimiter.fail(ipx);
      const l = links[sha(m[1])]; if (!live(l)) return notFound();
      const send = async () => { l.dl++; save(); return streamStore(req, res, store, l.rel, { name: l.name, size: l.size, extraHeaders: { 'X-Robots-Tag': 'noindex' } }); };
      const page = (err = '') => { const body = `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Téléchargement</title><link rel="stylesheet" href="/public.css"><main class="card"><h1>📥 ${esc(l.name)}</h1><p class="muted">${humanBytes(l.size)} · valable jusqu'au ${esc(new Date(l.exp).toLocaleString('fr-FR'))}${l.maxDl ? ` · ${l.maxDl - l.dl} téléchargement(s) restant(s)` : ''}</p>${err ? `<p class="err">${esc(err)}</p>` : ''}<form method="post" action="/d/${m[1]}/get">${l.pw ? '<input type="password" name="password" placeholder="Mot de passe" autocomplete="off" required>' : ''}<button type="submit">Télécharger</button></form></main></html>`; res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...PAGE_HDR }); res.end(body); return true; };
      if (!m[2]) return page();
      if (req.method === 'GET' || req.method === 'HEAD') { if (l.pw) return page(); return (await send(), true); }   // un lien sans mot de passe peut être téléchargé directement
      if (req.method !== 'POST') { res.writeHead(405, PAGE_HDR); res.end(); return true; }
      if (l.pw) {
        if (limiter.blocked(ipx)) { res.writeHead(429, { 'Retry-After': '900', ...PAGE_HDR }); res.end('Trop d\'essais.'); return true; }
        const body = await new Promise((r) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n < 2048) c.push(d); }); req.on('end', () => r(Buffer.concat(c).toString())); req.on('error', () => r('')); });
        const pw = new URLSearchParams(body).get('password') ?? ''; if (!verifyPassword(pw, l.pw)) { limiter.fail(ipx); await new Promise(r => setTimeout(r, 500)); return page('Mot de passe incorrect.'); } limiter.ok(ipx);
      } else req.resume();
      return (await send(), true);
    },
    stop() { clearInterval(timer); for (const r of streams) { try { r.end(); } catch { /* */ } } streams.clear(); },
    clipStreams: () => streams.size,
    _links: () => links,
  };
}
