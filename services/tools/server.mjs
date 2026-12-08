#!/usr/bin/env node
// services/tools/server.mjs — Cheezivo Tools (tourne sur ORACLE : traitement). Le stockage est sur l'ASUS via l'agent (Store) ; sans ASUS : dossier local.
// Sécurité : connexion obligatoire (scrypt), session HttpOnly + SameSite=Strict persistante (empreintes seulement), CSRF, limiteur d'essais, CSP stricte,
// fichiers toujours en téléchargement. Seuls /d/<jeton>, /v/… (lecteur) et /public.css sont accessibles sans connexion — et seulement pour ce qui a été explicitement partagé.
// Lancement : service systemd (activation par socket + arrêt à l'inactivité) ou `node server.mjs`.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { json, readJson, SECURITY_HEADERS } from '../common/http.js';
import { verifyPassword, safeEqual, randomToken, FailLimiter } from '../common/auth.js';
import { diskSpace, humanBytes, rmrf, safeName } from '../common/safe.js';
import { zipStream } from '../common/zipstream.js';
import { streamStore } from '../common/storestream.js';
import { JobManager } from './jobs.js';
import { TOOLS, CATEGORIES, publicTool } from './index.js';
import { have } from './exec.js';
import { planRename, normalizeRules } from './rename.js';
import { createStore, cleanRel, TOP, StoreError, downMessage, readText, writeText } from './store.js';
import { sniff, capabilities, targetsFor, targetLabel, LABEL } from './formats.js';
import { createTransfer } from './transfer.js';
import { createRtc, iceFromEnv } from './rtc.js';
import { asusEnabled } from '../common/asus-client.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/videos.js': ['videos.js', 'text/javascript; charset=utf-8'], '/rtc.js': ['rtc.js', 'text/javascript; charset=utf-8'], '/i18n.js': ['i18n.js', 'text/javascript; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/public.css': ['public.css', 'text/css; charset=utf-8'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'] };
const SESSION_TTL = 12 * 3600e3;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const STORE_OPS = new Set(['rename', 'mkdir', 'sha256', 'du', 'dupes', 'split', 'join', 'removeTree']);

// Une adresse publique du type tools.138-2-189-208.sslip.io (ou nip.io) ÉCRIT l'IP du serveur dans l'URL : visible dans les liens partagés, les iframes et les journaux publics de certificats.
export const hostWarning = (base) => { try { if (!base) return null; const h = new URL(base).hostname; if (/(^|\.)(\d{1,3}[-.]){3}\d{1,3}(\.|$)/.test(h) || /(^|\.)(sslip|nip)\.io$/.test(h)) return 'ip_in_hostname'; return /^https:/.test(base) ? null : 'not_https'; } catch { return null; } };
export async function createToolsServer(opts = {}) {
  const env = (k, d) => process.env[k] ?? d;
  const cfg = {
    user: opts.user ?? env('TOOLS_USER', 'admin'), passHash: opts.passHash ?? env('TOOLS_PASS_HASH', ''), dataDir: opts.dataDir ?? env('TOOLS_DATA', '/var/lib/cheezivo-tools-oracle'),
    trustProxy: opts.trustProxy ?? env('TOOLS_TRUST_PROXY') === '1', cookieSecure: opts.cookieSecure ?? env('TOOLS_COOKIE_SECURE'), publicBase: opts.publicBase ?? env('TOOLS_PUBLIC_URL', ''),
    allowedOrigins: (opts.allowedOrigins ?? env('TOOLS_ALLOWED_ORIGINS', '')).split(',').map(s => s.trim()).filter(Boolean), idleMin: opts.idleMin ?? parseFloat(env('TOOLS_IDLE_MIN', '0')),
  };
  if (!cfg.passHash.startsWith('scrypt$')) throw new Error('TOOLS_PASS_HASH manquant (voir deploy/tools/install-oracle-tools.sh)');
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const store = opts.store ?? createStore({ dataDir: cfg.dataDir });
  const rtc = createRtc({ iceServers: opts.iceServers ?? iceFromEnv(env) });
  const jm = opts.jobManager ?? new JobManager({ dataDir: path.join(cfg.dataDir, 'work'), store, capacity: parseInt(env('TOOLS_CAPACITY', '2'), 10), ttlHours: parseFloat(env('TOOLS_TTL_HOURS', '24')), maxUploadGb: parseFloat(env('TOOLS_MAX_UPLOAD_GB', '20')),
    maxTempGb: parseFloat(env('TOOLS_MAX_TEMP_GB', '40')), maxOutputGb: parseFloat(env('TOOLS_MAX_OUTPUT_GB', '40')), minFreeGb: parseFloat(env('TOOLS_MIN_FREE_GB', '5')), jobTimeoutMin: parseFloat(env('TOOLS_JOB_TIMEOUT_MIN', '240')), maxPerUserQueue: opts.maxPerUserQueue ?? parseInt(env('TOOLS_MAX_QUEUE', '30'), 10), moduleOptions: opts.moduleOptions ?? {} });
  const transfer = createTransfer({ store, dataDir: cfg.dataDir, publicBase: cfg.publicBase, uploads: { take: (id) => jm.takeUpload(id), remove: (id) => jm.removeUpload(id) }, clipFileMax: parseFloat(env('TOOLS_CLIP_FILE_MB', '100')) * 1048576, clipFilesMax: parseInt(env('TOOLS_CLIP_FILES', '20'), 10), clipTotalMax: parseFloat(env('TOOLS_CLIP_TOTAL_MB', '500')) * 1048576 });

  // ── sessions persistantes (seules les empreintes sont écrites sur disque) ──
  const sessFile = path.join(cfg.dataDir, 'sessions.json'); let sessions = new Map();
  try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(sessFile, 'utf8')))) if (v.exp > Date.now()) sessions.set(k, v); } catch { /* aucune */ }
  let saveT = null; const saveSessions = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { fs.writeFileSync(sessFile, JSON.stringify(Object.fromEntries(sessions)), { mode: 0o600 }); } catch { /* ok */ } }, 500); saveT.unref?.(); };
  const limiter = new FailLimiter({ max: 5, windowMs: 10 * 60_000, blockMs: 10 * 60_000 }); let lastActivity = Date.now();
  const clientIp = (req) => (cfg.trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket.remoteAddress || '?';
  const isHttps = (req) => !!req.socket.encrypted || (cfg.trustProxy && req.headers['x-forwarded-proto'] === 'https');
  const cookieOf = (req, name) => (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(`${name}=`))?.slice(name.length + 1);
  const sessionOf = (req) => { const t = cookieOf(req, 'cz_session'); if (!t) return null; const k = sha(t); const s = sessions.get(k); if (!s || s.exp < Date.now()) { if (s) { sessions.delete(k); saveSessions(); } return null; } if (s.exp - Date.now() < SESSION_TTL - 3600e3) { s.exp = Date.now() + SESSION_TTL; saveSessions(); } return { key: k, csrf: s.csrf }; };
  const sameOrigin = (req) => { const o = req.headers.origin; if (!o) return true; try { const u = new URL(o); return u.host === req.headers.host || cfg.allowedOrigins.includes(u.origin); } catch { return false; } };
  const fail = (res, code, msg, extra = {}) => json(res, code, { ok: false, error: msg, ...extra });
  const errOf = (res, e) => (e instanceof StoreError || e?.status ? fail(res, e.status ?? 500, e.message, e.extra ?? {}) : (console.error('[tools]', e), fail(res, 500, 'Erreur interne.')));
  const sweepS = setInterval(() => { const n = Date.now(); let ch = false; for (const [k, s] of sessions) if (s.exp < n) { sessions.delete(k); ch = true; } if (ch) saveSessions(); }, 600_000); sweepS.unref();
  const ctxMods = { fail, store, jm, cfg, errOf, sha };
  const mods = (opts.modules ?? []).map(f => f({ store, jm, cfg, fail, errOf, sessionOf, moduleOptions: opts.moduleOptions ?? {} }));   // modules ajoutés (lecteur vidéo, torrent…) : { api(), pub(), busy(), stop() }

  async function api(req, res, u) {
    const p = u.pathname; const method = req.method;
    if (p === '/api/login' && method === 'POST') {
      const ip = clientIp(req); if (!sameOrigin(req)) return fail(res, 403, 'Origine refusée.');
      if (limiter.blocked(ip)) { res.setHeader?.('Retry-After', String(limiter.retryAfter(ip))); return fail(res, 429, `Trop d'essais. Réessaie dans ${Math.ceil(limiter.retryAfter(ip) / 60)} min.`); }
      let b; try { b = await readJson(req, 4096); } catch { return fail(res, 400, 'Requête invalide.'); }
      const good = safeEqual(b.username ?? '', cfg.user) & verifyPassword(b.password ?? '', cfg.passHash) ? true : false;
      if (!good) { limiter.fail(ip); await new Promise(r => setTimeout(r, 600)); return fail(res, 401, 'Identifiant ou mot de passe incorrect.'); }
      limiter.ok(ip); const token = randomToken(32); const csrf = randomToken(24); sessions.set(sha(token), { exp: Date.now() + SESSION_TTL, csrf }); saveSessions();
      const secure = cfg.cookieSecure === '1' || (cfg.cookieSecure !== '0' && isHttps(req));
      return json(res, 200, { ok: true, csrf }, { 'Set-Cookie': `cz_session=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${secure ? '; Secure' : ''}` });
    }
    const s = sessionOf(req);
    if (p === '/api/session' && method === 'GET') return s ? json(res, 200, { ok: true, authenticated: true, csrf: s.csrf, user: cfg.user }) : json(res, 200, { ok: true, authenticated: false });
    if (p === '/api/video-history' || p.startsWith('/api/video-history/')) {
      for (const m of mods) { const r = await m.api?.(req, res, u, p, method, ctxMods); if (r) return; }
      return fail(res, 404, 'Introuvable.');
    }
    if (!s) return fail(res, 401, 'Connexion requise.');
    if (method !== 'GET' && method !== 'HEAD') { if (!sameOrigin(req) || !safeEqual(req.headers['x-csrf-token'] ?? '', s.csrf)) return fail(res, 403, 'Jeton de sécurité invalide : recharge la page.'); }
    if (p === '/api/logout' && method === 'POST') { sessions.delete(s.key); saveSessions(); return json(res, 200, { ok: true }, { 'Set-Cookie': 'cz_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' }); }

    // ── infos ──
    if (p === '/api/tools' && method === 'GET') return json(res, 200, { ok: true, categories: CATEGORIES, tools: TOOLS.map(publicTool) });
    if (p === '/api/status' && method === 'GET') {
      const d = diskSpace(cfg.dataDir); const st = await store.ready({ quick: true }).catch(() => ({ up: false })); const act = jm.list().filter(j => ['queued', 'running'].includes(j.status)).length;
      return json(res, 200, { ok: true, publicHostWarning: hostWarning(cfg.publicBase), disk: d, temp: jm.tempBytes(), ttlHours: jm.ttl / 3600e3, maxUpload: jm.maxUpload, storage: { kind: store.kind, up: !!st.up, free: st.free ?? null, usable: st.usable ?? null, reason: st.reason ?? null, message: st.up ? null : downMessage(st) }, jobs: act, capacity: jm.capacity, caps: capabilities(), publicBase: cfg.publicBase });
    }
    // ── détection de format + conversions possibles ──
    if (p === '/api/detect' && method === 'POST') {
      let b; try { b = await readJson(req, 64 * 1024); } catch { return fail(res, 400, 'Requête invalide.'); }
      const out = []; for (const r of (Array.isArray(b.inputs) ? b.inputs : []).slice(0, 200)) {
        try {
          let sn, name;
          if (r.upload) { const up = jm.uploads.get(String(r.upload)); if (!up?.done) { out.push({ error: 'introuvable' }); continue; } name = up.name; sn = sniff(up.path, name); }
          else { const rel = cleanRel(r.rel); name = path.basename(rel); const rd = await store.read(rel, { start: 0, end: 8191 }); const chunks = []; for await (const c of rd.body) chunks.push(c); const tmp = path.join(cfg.dataDir, 'work', 'tmp', `d-${crypto.randomBytes(5).toString('hex')}`); fs.mkdirSync(path.dirname(tmp), { recursive: true }); fs.writeFileSync(tmp, Buffer.concat(chunks)); try { sn = sniff(tmp, name); } finally { fs.rmSync(tmp, { force: true }); } }
          out.push({ name, format: sn.format, label: LABEL[sn.format] ?? sn.format, kind: sn.kind, mismatch: sn.mismatch, targets: targetsFor(sn.format).map(t => ({ value: t, label: targetLabel(t) })) });
        } catch (e) { out.push({ error: e.message }); }
      }
      return json(res, 200, { ok: true, files: out });
    }

    // ── envois par morceaux, reprenables ──
    if (p === '/api/uploads' && method === 'POST') { let b; try { b = await readJson(req, 4096); } catch { return fail(res, 400, 'Requête invalide.'); } try { return json(res, 200, { ok: true, upload: jm.startUpload(b.name, b.size) }); } catch (e) { return errOf(res, e); } }
    const um = /^\/api\/uploads\/([\w-]{6,30})$/.exec(p);
    if (um && method === 'GET') { try { return json(res, 200, { ok: true, upload: jm.uploadStatus(um[1]) }); } catch (e) { return errOf(res, e); } }
    if (um && method === 'PUT') { try { return json(res, 200, { ok: true, upload: await jm.appendChunk(um[1], parseInt(u.searchParams.get('offset') ?? '-1', 10), req) }); } catch (e) { req.resume(); return errOf(res, e); } }
    if (um && method === 'DELETE') return json(res, 200, { ok: jm.removeUpload(um[1]) });

    // ── tâches ──
    { const bm = /^\/api\/batches\/([\w-]{6,40})(\/cancel)?$/.exec(p);
      if (bm && method === 'GET' && !bm[2]) { const v = jm.batchView(bm[1]); return v ? json(res, 200, { ok: true, batch: v }) : fail(res, 404, 'Lot introuvable.'); }
      if (bm && method === 'POST' && bm[2]) { if (!jm.batchView(bm[1])) return fail(res, 404, 'Lot introuvable.'); return json(res, 200, { ok: true, cancelled: jm.cancelBatch(bm[1]) }); } }
    if (p === '/api/jobs' && method === 'POST') { let b; try { b = await readJson(req, 3 * 1024 * 1024); } catch (e) { return fail(res, e.status ?? 400, 'Requête invalide.'); } try { if (b.bundle === true && b.batch === true) return fail(res, 400, 'Lot et assemblage sont exclusifs : choisis un seul résultat OU un travail par fichier.'); if (b.batch === true) { const r = await jm.submitBatch(String(b.tool ?? ''), b.inputs, b.options ?? {}, { label: b.label, consume: b.keepUpload !== true }); return json(res, 202, { ok: true, batch: { id: r.id, total: r.total, rejected: r.rejected, jobs: r.jobs } }); } return json(res, 202, { ok: true, job: await jm.submit(String(b.tool ?? ''), b.inputs, b.options ?? {}, { label: b.label, consume: b.keepUpload !== true, bundle: b.bundle === true }) }); } catch (e) { return errOf(res, e); } }
    if (p === '/api/jobs' && method === 'GET') return json(res, 200, { ok: true, jobs: jm.list() });
    const jmm = /^\/api\/jobs\/([\w-]{6,30})(?:\/(zip|resave|keep|files\/(.+)))?$/.exec(p);
    if (jmm) {
      const job = jm.get(jmm[1]); if (!job) return fail(res, 404, 'Tâche introuvable (peut-être effacée).');
      if (!jmm[2]) { if (method === 'GET') return json(res, 200, { ok: true, job: jm.view(job) }); if (method === 'DELETE') { job.status === 'running' || job.status === 'queued' ? jm.cancel(job.id) : jm.remove(job.id); return json(res, 200, { ok: true }); } }
      if (jmm[2] === 'resave' && method === 'POST') { try { return json(res, 200, { ok: true, job: await jm.resave(job.id) }); } catch (e) { return errOf(res, e); } }
      if (jmm[2] === 'zip' && method === 'GET') {
        if (!job.files.length) return fail(res, 404, 'Aucun fichier.');
        const zname = safeName(`${job.toolName.replace(/\s+/g, '_')}_${job.id.slice(0, 5)}.zip`);
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${zname}"`, ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
        const ac = new AbortController(); res.on('close', () => ac.abort());
        const entries = job.files.map(f => ({ name: f.name, open: async function* () { const r = await store.read(f.rel, { signal: ac.signal }); yield* r.body; } }));
        try { for await (const c of zipStream(entries, { signal: ac.signal })) { if (!res.write(c)) await new Promise(r => res.once('drain', r)); } res.end(); } catch { res.destroy(); } return;
      }
      if (jmm[3] && (method === 'GET' || method === 'HEAD')) {
        const name = decodeURIComponent(jmm[3]); const f = job.files.find(x => x.name === name); if (!f) { const kp = jm.keptOutputPath(job.id, name); if (!kp) return fail(res, 404, 'Fichier introuvable.'); const { sendFile } = await import('../common/http.js'); return sendFile(req, res, kp, { name: path.basename(kp) }); }
        return streamStore(req, res, store, f.rel, { name: path.basename(f.name), size: f.size });
      }
    }

    // ── Mes fichiers (stockage) ──
    if (p === '/api/storage' && method === 'GET') {
      try {
        const dir = (u.searchParams.get('dir') ?? '').replace(/^\/+|\/+$/g, ''); const st = await store.ready();
        if (!dir) { const items = []; for (const t of TOP) { let size = null; items.push({ name: t, rel: t, type: 'dir', size, mtime: 0 }); } return json(res, 200, { ok: true, dir: '', items, free: st.free ?? null, usable: st.usable ?? null }); }
        const rel = cleanRel(dir, { allowTop: true }); const items = (await store.list(rel)).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1)); return json(res, 200, { ok: true, dir: rel, items, free: st.free ?? null, usable: st.usable ?? null });
      } catch (e) { return errOf(res, e); }
    }
    if (p === '/api/storage/file' && (method === 'GET' || method === 'HEAD')) { try { const rel = cleanRel(u.searchParams.get('rel')); return await streamStore(req, res, store, rel, { name: path.basename(rel) }); } catch (e) { return errOf(res, e); } }
    if (p === '/api/storage' && method === 'DELETE') {
      let b; try { b = await readJson(req, 4096); } catch { return fail(res, 400, 'Requête invalide.'); } try { const rel = cleanRel(b.rel); if (b.confirm !== rel) return fail(res, 400, 'Confirmation manquante.'); await store.remove(rel, { recursive: b.recursive === true }); return json(res, 200, { ok: true }); } catch (e) { return errOf(res, e); }
    }
    if (p === '/api/storage/op' && method === 'POST') {
      let b; try { b = await readJson(req, 1024 * 1024); } catch { return fail(res, 400, 'Requête invalide.'); } if (!STORE_OPS.has(b.op)) return fail(res, 400, 'Opération inconnue.');
      try { const r = await store.op(b.op, b.args ?? {}); return json(res, 200, { ok: true, result: r }); } catch (e) { return errOf(res, e); }
    }
    // ── renommage en masse : aperçu puis application (même calcul des deux côtés ; l'ASUS applique tout ou rien, avec retour arrière) ──
    if ((p === '/api/rename/preview' || p === '/api/rename/apply') && method === 'POST') {
      let b; try { b = await readJson(req, 1024 * 1024); } catch { return fail(res, 400, 'Requête invalide.'); }
      try {
        const dir = cleanRel(String(b.dir ?? ''), { allowTop: true }); const names = Array.isArray(b.names) ? b.names.map(String) : []; if (!names.length) return fail(res, 400, 'Aucun élément sélectionné.');
        const listing = await store.list(dir); const byName = new Map(listing.map(i => [i.name, i])); const missing = names.filter(n => !byName.has(n)); if (missing.length) return fail(res, 404, `Introuvable : ${missing[0]}`);
        const sel = new Set(names); const rules = normalizeRules(b.rules); const plan = planRename(names.map(n => ({ name: n, type: byName.get(n).type })), rules, { existing: listing.filter(i => !sel.has(i.name)).map(i => i.name) });
        const errors = plan.filter(x => x.error).length; const changes = plan.filter(x => x.changed && !x.error);
        if (p.endsWith('/preview')) return json(res, 200, { ok: true, plan, errors, changes: changes.length });
        if (errors) return fail(res, 409, `Renommage refusé : ${errors} conflit(s) ou nom(s) invalide(s). Rien n'a été modifié.`);
        if (!changes.length) return json(res, 200, { ok: true, renamed: 0 });
        const r = await store.op('rename', { items: changes.map(x => ({ from: `${dir}/${x.from}`, to: `${dir}/${x.to}` })) }); return json(res, 200, { ok: true, renamed: r.renamed ?? changes.length });
      } catch (e) { return errOf(res, e); }
    }
    if (p === '/api/storage/keep' && method === 'POST') {       // garder un envoi temporaire dans « saved »
      let b; try { b = await readJson(req, 4096); } catch { return fail(res, 400, 'Requête invalide.'); } const up = jm.uploads.get(String(b.upload ?? '')); if (!up?.done) return fail(res, 404, 'Envoi introuvable.');
      try { const rel = cleanRel(`saved/${safeName(up.name)}`); await store.push(up.path, rel, { overwrite: false }); return json(res, 200, { ok: true, rel }); } catch (e) { return errOf(res, e); }
    }
    if (p === '/api/storage/text' && method === 'GET') { try { return json(res, 200, { ok: true, text: await readText(store, u.searchParams.get('rel')) }); } catch (e) { return errOf(res, e); } }
    if (p === '/api/storage/text' && method === 'PUT') { let b; try { b = await readJson(req, 3 * 1024 * 1024); } catch { return fail(res, 400, 'Requête invalide.'); } try { const r = await writeText(store, b.rel, b.text, { overwrite: b.overwrite === true, tmpDir: path.join(cfg.dataDir, 'work', 'tmp') }); return json(res, 200, { ok: true, size: r.size }); } catch (e) { return errOf(res, e); } }

    for (const m of [transfer, rtc, ...mods]) { const r = await m.api?.(req, res, u, p, method, ctxMods); if (r) return; }
    return fail(res, 404, 'Introuvable.');
  }

  const busy = () => jm.list().some(j => j.status === 'queued' || j.status === 'running') || jm.load() > 0 || mods.some(m => m.busy?.());
  const server = http.createServer((req, res) => {
    lastActivity = Date.now(); const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) return api(req, res, u).catch(e => { console.error('[tools]', e); if (!res.headersSent) fail(res, 500, 'Erreur interne.'); else res.destroy(); });
    (async () => {
      for (const m of [transfer, ...mods]) if (await m.pub?.(req, res, u)) return;
      const st = STATIC[u.pathname]; if (!st || (req.method !== 'GET' && req.method !== 'HEAD')) { res.writeHead(404, SECURITY_HEADERS); return res.end('Not found'); }
      let body; try { body = fs.readFileSync(path.join(PUBLIC, st[0])); } catch { res.writeHead(404, SECURITY_HEADERS); return res.end('Not found'); }
      res.writeHead(200, { 'Content-Type': st[1], 'Content-Length': body.length, 'Cache-Control': 'no-cache', ...SECURITY_HEADERS }); res.end(req.method === 'HEAD' ? undefined : body);
    })().catch(e => { console.error('[tools]', e); if (!res.headersSent) { res.writeHead(500, SECURITY_HEADERS); res.end('Erreur'); } else res.destroy(); });
  });
  server.requestTimeout = 0; server.headersTimeout = 30_000; server.keepAliveTimeout = 30_000; server.maxHeadersCount = 60;
  // arrêt à l'inactivité (le socket systemd relance le service à la prochaine visite)
  let idleTimer = null; if (cfg.idleMin > 0) { idleTimer = setInterval(() => { if (!busy() && Date.now() - lastActivity > cfg.idleMin * 60_000) { console.log('[tools] inactif : arrêt (le socket le relancera)'); close().then(() => process.exit(0)); } }, 30_000); idleTimer.unref(); }
  const close = () => { clearInterval(sweepS); clearInterval(idleTimer); transfer.stop(); rtc.stop(); for (const m of mods) m.stop?.(); jm.stop(); return new Promise(r => { server.close(() => r()); server.closeAllConnections?.(); setTimeout(r, 1500).unref(); }); };
  return { server, jm, cfg, store, sessions, transfer, rtc, mods, close, touch: () => { lastActivity = Date.now(); } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const bind = process.env.TOOLS_BIND ?? '127.0.0.1'; const port = parseInt(process.env.TOOLS_PORT ?? '8800', 10);
  if ((bind === '0.0.0.0' || bind === '::') && process.env.TOOLS_ALLOW_ANY !== '1') { console.error('Refus : TOOLS_BIND=0.0.0.0 exposerait l\'interface à tout le réseau. Utilise 127.0.0.1 derrière Caddy.'); process.exit(2); }
  const factories = []; for (const f of ['./video/index.js']) { try { const m = await import(f); factories.push(...(m.moduleFactories ?? [])); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') console.error('[tools] module', f, e.message); } }
  const t = await createToolsServer({ modules: factories });
  const ready = () => console.log(`[tools] prêt — stockage ${t.store.kind === 'asus' ? 'ASUS' : 'local'}, ${TOOLS.filter(x => (x.needs ?? []).every(have)).length}/${TOOLS.length} outils — ${humanBytes(diskSpace(t.cfg.dataDir).free)} libres`);
  if (Number(process.env.LISTEN_FDS) >= 1) t.server.listen({ fd: 3 }, ready); else t.server.listen(port, bind, ready);
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => t.close().then(() => process.exit(0)));
}
