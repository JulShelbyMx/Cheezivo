#!/usr/bin/env node
// services/asus-agent/agent.mjs — agent de stockage + téléchargements, à lancer sur le serveur ASUS.
// API HTTP privée (jeton obligatoire), écoute UNIQUEMENT sur l'adresse indiquée (IP Tailscale), jamais sur 0.0.0.0 sans AGENT_ALLOW_ANY=1.
// Rien en dehors de AGENT_ROOT n'est lu, écrit ni supprimé.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { resolveInside, safeName, diskSpace, dirSize, rmrf, humanBytes } from '../common/safe.js';
import { safeEqual, randomToken, FailLimiter } from '../common/auth.js';
import { assertPublicUrl } from '../common/net.js';
import { createOps, OpError } from './ops.js';
import { buildArgs, runYtDlp, collectOutputs, detectPlatform, hasBinary, MODES } from '../common/media.js';

export const VERSION = '1.2.0';
export const PROTO = 2;   // version du protocole Oracle↔agent (≥2 : /v1/ops, statut en O(1)). Oracle refuse un agent plus ancien avec un message clair.
const GB = 1024 ** 3;
const MAX_CHUNK = 1 * GB;

export function createAgent(opts = {}) {
  // Espace utilisé : calculé en TÂCHE DE FOND (asynchrone, cède la main entre les dossiers), jamais dans la réponse de /v1/status.
  // (Avant : un scan synchrone de tout le stockage à chaque appel bloquait l'agent sur un gros disque → faux « ASUS injoignable ».)
  const usage = { bytes: null, at: 0, scanning: false };
  const scanUsage = async () => {
    if (usage.scanning) return; usage.scanning = true; let total = 0;
    try { const stack = [cfg.root]; while (stack.length) { const d = stack.pop(); let ents; try { ents = await fs.promises.readdir(d, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) { const p = path.join(d, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) stack.push(p); else { try { total += (await fs.promises.stat(p)).size; } catch { /* disparu */ } } } }
      usage.bytes = total; usage.at = Date.now(); } finally { usage.scanning = false; }
  };
  const cfg = {
    root: opts.root ?? process.env.AGENT_ROOT ?? '/mnt/storage/cheezivo',
    token: opts.token ?? process.env.AGENT_TOKEN ?? '',
    minFree: (opts.minFreeGb ?? parseFloat(process.env.AGENT_MIN_FREE_GB ?? '20')) * GB,
    maxJobs: opts.maxJobs ?? parseInt(process.env.AGENT_MAX_JOBS ?? '2', 10),
    ytdlp: opts.ytdlp ?? process.env.YTDLP_BIN ?? 'yt-dlp',
    lookup: opts.lookup,                       // tests : résolveur DNS factice
    cookiesDir: null,
  };
  if (!cfg.token || cfg.token.length < 24) throw new Error('AGENT_TOKEN manquant ou trop court (24 caractères minimum)');
  fs.mkdirSync(cfg.root, { recursive: true });
  for (const d of ['incoming', 'downloads', 'results', 'saved', '.tmp', '.jobs']) fs.mkdirSync(path.join(cfg.root, d), { recursive: true });
  cfg.cookiesDir = path.join(cfg.root, '.tmp');
  const ops = createOps(cfg.root);
  const limiter = new FailLimiter({ max: 8, windowMs: 10 * 60_000, blockMs: 10 * 60_000 });

  // ── Jobs de téléchargement ────────────────────────────────────────────────
  const jobs = new Map(); const queue = []; let running = 0;
  const jobFile = (id) => path.join(cfg.root, '.jobs', `${id}.json`);
  const saveJob = (j) => { try { fs.writeFileSync(jobFile(j.id), JSON.stringify({ ...j, controller: undefined })); } catch { /* disque plein : l'état mémoire reste valable */ } };
  const publicJob = (j) => ({ id: j.id, status: j.status, url: j.url, platform: j.platform, mode: j.mode, createdAt: j.createdAt, startedAt: j.startedAt ?? null, endedAt: j.endedAt ?? null,
    progress: j.progress ?? null, files: j.files ?? [], error: j.error ?? null, errCode: j.errCode ?? null, dir: j.dir });
  for (const f of fs.readdirSync(path.join(cfg.root, '.jobs'))) {            // jobs d'avant un redémarrage : ceux « en cours » sont marqués interrompus
    try { const j = JSON.parse(fs.readFileSync(path.join(cfg.root, '.jobs', f), 'utf8')); if (j.status === 'running' || j.status === 'queued') { j.status = 'interrupted'; j.errCode = 'restart'; j.endedAt = Date.now(); } jobs.set(j.id, j); saveJob(j); } catch { /* fichier illisible */ }
  }

  async function runJob(j) {
    j.status = 'running'; j.startedAt = Date.now(); saveJob(j);
    const outAbs = path.join(cfg.root, j.dir); fs.mkdirSync(outAbs, { recursive: true });
    let cookiesFile = null;
    try {
      if (j.cookies) { cookiesFile = path.join(cfg.cookiesDir, `ck-${j.id}.txt`); fs.writeFileSync(cookiesFile, j.cookies, { mode: 0o600 }); }
      const free = diskSpace(cfg.root).free - cfg.minFree;
      if (free < 300 * 1024 * 1024) { j.status = 'failed'; j.errCode = 'nospace'; j.error = 'Pas assez d\'espace libre sur le serveur de stockage.'; return; }
      const args = buildArgs(j.spec, { outDir: outAbs, cookiesFile, budgetBytes: free, ffmpegDir: null });
      const r = await runYtDlp(args, { outDir: outAbs, bin: cfg.ytdlp, signal: j.controller.signal, timeoutMs: (parseFloat(process.env.AGENT_JOB_TIMEOUT_MIN ?? '360')) * 60_000, budgetBytes: free,
        onProgress: (p) => { j.progress = p; } });
      j.files = collectOutputs(outAbs).map(f => ({ name: f.name, rel: path.posix.join(j.dir, f.name), size: f.size }));
      if (r.cancelled) { j.status = 'cancelled'; j.errCode = 'cancelled'; }
      else if (r.code === 0 && j.files.length) j.status = 'done';
      else { j.status = 'failed'; j.errCode = r.timedOut ? 'timeout' : (r.errCode ?? 'unknown'); j.error = String(r.stderr).split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 300); }
    } catch (e) { j.status = 'failed'; j.errCode = 'internal'; j.error = String(e.message).slice(0, 200); }
    finally {
      j.endedAt = Date.now(); if (cookiesFile) rmrf(cookiesFile); delete j.cookies; saveJob(j);
      if (!j.files?.length) { try { fs.rmdirSync(outAbs); } catch { /* non vide ou déjà parti */ } }
      running--; pump();
    }
  }
  function pump() { while (running < cfg.maxJobs && queue.length) { const j = queue.shift(); if (j.status !== 'queued') continue; running++; runJob(j); } }

  // ── Utilitaires HTTP ──────────────────────────────────────────────────────
  const json = (res, code, obj) => { const b = Buffer.from(JSON.stringify(obj)); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' }); res.end(b); };
  const readJson = (req, max = 64 * 1024) => new Promise((resolve, reject) => { let n = 0; const c = []; req.on('data', d => { n += d.length; if (n > max) { reject(Object.assign(new Error('too_large'), { status: 413 })); req.destroy(); } else c.push(d); }); req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(c).toString() || '{}')); } catch { reject(Object.assign(new Error('invalid_json'), { status: 400 })); } }); req.on('error', reject); });
  const relOf = (u) => decodeURIComponent(u.pathname.slice('/v1/files/'.length));
  const hashFile = (abs) => new Promise((resolve, reject) => { const h = crypto.createHash('sha256'); fs.createReadStream(abs).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject); });
  const entry = (abs, root) => { const st = fs.lstatSync(abs); return { name: path.basename(abs), rel: path.relative(root, abs).split(path.sep).join('/'), type: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? 0 : st.size, mtime: Math.floor(st.mtimeMs) }; };

  async function handle(req, res) {
    const ip = req.socket.remoteAddress ?? '?';
    if (limiter.blocked(ip)) { res.setHeader('Retry-After', String(limiter.retryAfter(ip))); return json(res, 429, { ok: false, error: 'too_many_failures' }); }
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!m || !safeEqual(m[1], cfg.token)) { limiter.fail(ip); return json(res, 401, { ok: false, error: 'unauthorized' }); }
    limiter.ok(ip);
    const u = new URL(req.url, 'http://x'); const p = u.pathname;

    if (p === '/v1/status' && req.method === 'GET') {
      const d = diskSpace(cfg.root);
      return json(res, 200, { ok: true, version: VERSION, root: cfg.root, free: d.free, total: d.total, usable: Math.max(0, d.free - cfg.minFree), minFree: cfg.minFree, used: usage.bytes, usedAt: usage.at, proto: PROTO,
        jobs: { running, queued: queue.length }, tools: { ytdlp: hasBinary(cfg.ytdlp), ffmpeg: hasBinary('ffmpeg') } });
    }
    if (p === '/v1/list' && req.method === 'GET') {
      const abs = resolveInside(cfg.root, u.searchParams.get('dir') ?? ''); if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) return json(res, 404, { ok: false, error: 'not_found' });
      const items = fs.readdirSync(abs).filter(n => !n.startsWith('.') && !n.endsWith('.czpart')).map(n => { try { return entry(path.join(abs, n), cfg.root); } catch { return null; } }).filter(Boolean);
      return json(res, 200, { ok: true, items });
    }
    if (p === '/v1/ops' && req.method === 'POST') {
      let body; try { body = await readJson(req, 256 * 1024); } catch (e) { return json(res, e.status ?? 400, { ok: false, error: 'bad_request' }); }
      const ctl = new AbortController(); res.on('close', () => { if (!res.writableEnded) ctl.abort(); });          // le client s'en va : on arrête le calcul
      try { return json(res, 200, { ok: true, ...(await ops.exec(String(body.op ?? ''), body, ctl.signal)) }); }
      catch (e) { if (e instanceof OpError) return json(res, e.status === 499 ? 499 : e.status, { ok: false, error: e.code, ...e.extra }); console.error('[agent] op', e); return json(res, 500, { ok: false, error: 'internal' }); }
    }
    if (p.startsWith('/v1/files/')) {
      const rel = relOf(u); const abs = resolveInside(cfg.root, rel);
      if (!abs || abs === fs.realpathSync(cfg.root)) return json(res, 400, { ok: false, error: 'invalid_path' });
      if (path.relative(fs.realpathSync(cfg.root), abs).split(path.sep)[0].startsWith('.')) return json(res, 403, { ok: false, error: 'protected' });   // .jobs, .tmp, .tools-data… : jamais lisibles ni modifiables via l'API
      if (req.method === 'HEAD' || req.method === 'GET') {
        let st; try { st = fs.statSync(abs); } catch { const part = abs + '.czpart'; if (fs.existsSync(part) && req.method === 'HEAD') { res.writeHead(404, { 'X-Part-Size': String(fs.statSync(part).size) }); return res.end(); } return json(res, 404, { ok: false, error: 'not_found' }); }
        if (!st.isFile()) return json(res, 400, { ok: false, error: 'not_a_file' });
        let start = 0, end = st.size - 1, code = 200; const hdr = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}` };
        const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
        if (r) { if (r[1] === '' && r[2] !== '') { start = Math.max(0, st.size - Number(r[2])); } else { start = Number(r[1]); if (r[2] !== '') end = Math.min(end, Number(r[2])); } if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); } code = 206; hdr['Content-Range'] = `bytes ${start}-${end}/${st.size}`; }
        hdr['Content-Length'] = String(end - start + 1); res.writeHead(code, hdr);
        if (req.method === 'HEAD' || st.size === 0) return res.end();
        return pipeline(fs.createReadStream(abs, { start, end }), res).catch(() => {});
      }
      if (req.method === 'PUT') {
        const len = Number(req.headers['content-length']); if (!Number.isFinite(len) || len < 0 || len > MAX_CHUNK) return json(res, 411, { ok: false, error: 'bad_length' });
        const base = path.basename(abs); if (base !== safeName(base) || base.endsWith('.czpart')) return json(res, 400, { ok: false, error: 'invalid_name' });
        const offset = Number(req.headers['x-upload-offset'] ?? 0); const final = req.headers['x-upload-final'] === '1'; const total = req.headers['x-upload-size'] != null ? Number(req.headers['x-upload-size']) : null;
        const part = abs + '.czpart';
        if (fs.existsSync(abs) && req.headers['x-upload-overwrite'] !== '1') return json(res, 409, { ok: false, error: 'exists' });
        if (diskSpace(cfg.root).free - cfg.minFree < len) { req.resume(); return json(res, 507, { ok: false, error: 'insufficient_storage' }); }
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
        if (offset === 0 && have > 0) rmrf(part);                         // nouveau départ
        else if (offset !== have && offset !== 0) { req.resume(); return json(res, 409, { ok: false, error: 'offset_mismatch', size: have }); }
        try { await pipeline(req, fs.createWriteStream(part, { flags: offset === 0 ? 'w' : 'a' })); } catch { return; }   // coupure : le .czpart reste, reprise possible
        const size = fs.statSync(part).size;
        if (!final) return json(res, 200, { ok: true, size });
        if (total != null && size !== total) return json(res, 422, { ok: false, error: 'size_mismatch', size, expected: total });
        const want = req.headers['x-upload-sha256'];
        if (want && (await hashFile(part)) !== String(want).toLowerCase()) { rmrf(part); return json(res, 422, { ok: false, error: 'checksum_mismatch' }); }
        fs.renameSync(part, abs); return json(res, 200, { ok: true, size, rel: path.relative(fs.realpathSync(cfg.root), abs).split(path.sep).join('/') });
      }
      if (req.method === 'DELETE') {
        if (!fs.existsSync(abs)) return json(res, 404, { ok: false, error: 'not_found' });
        const st = fs.lstatSync(abs);
        const top = path.relative(fs.realpathSync(cfg.root), abs).split(path.sep)[0];
        if (top.startsWith('.')) return json(res, 403, { ok: false, error: 'protected' });
        if (st.isDirectory() && u.searchParams.get('recursive') !== '1') return json(res, 409, { ok: false, error: 'is_directory' });
        const freed = st.isDirectory() ? dirSize(abs) : st.size; rmrf(abs); return json(res, 200, { ok: true, freed });
      }
      return json(res, 405, { ok: false, error: 'method_not_allowed' });
    }
    if (p === '/v1/jobs' && req.method === 'POST') {
      let body; try { body = await readJson(req, 256 * 1024); } catch (e) { return json(res, e.status ?? 400, { ok: false, error: e.message }); }
      const s = body.spec ?? {}; let url; try { url = await assertPublicUrl(s.url, cfg.lookup ? { lookup: cfg.lookup } : {}); } catch (e) { return json(res, 400, { ok: false, error: e.message }); }
      if (s.mode && !MODES.includes(s.mode)) return json(res, 400, { ok: false, error: 'invalid_mode' });
      if (running + queue.length >= 50) return json(res, 429, { ok: false, error: 'queue_full' });
      const id = randomToken(9); const plat = detectPlatform(url);
      const spec = { url, mode: s.mode ?? 'video', quality: s.quality, format: s.format, playlist: !!s.playlist, maxItems: Math.min(500, Math.max(0, Math.floor(Number(s.maxItems) || 0))), subtitles: !!s.subtitles, subLangs: /^[a-zA-Z,\-*]{1,40}$/.test(s.subLangs ?? '') ? s.subLangs : undefined, metadata: s.metadata !== false,
        clip: s.clip && /^[0-9:.]{0,12}$/.test(s.clip.start ?? '') && /^[0-9:.]{0,12}$/.test(s.clip.end ?? '') ? { start: s.clip.start, end: s.clip.end } : undefined };
      const dir = path.posix.join('downloads', `${new Date().toISOString().slice(0, 10)}_${plat.id}_${id}`);
      const j = { id, status: 'queued', url, platform: plat, mode: spec.mode, spec, dir, createdAt: Date.now(), cookies: typeof body.cookies === 'string' && body.cookies.length < 200_000 ? body.cookies : null, controller: new AbortController(), files: [] };
      jobs.set(id, j); queue.push(j); saveJob(j); pump(); return json(res, 202, { ok: true, job: publicJob(j) });
    }
    if (p === '/v1/jobs' && req.method === 'GET') return json(res, 200, { ok: true, jobs: [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(publicJob) });
    const jm = /^\/v1\/jobs\/([\w-]{6,40})$/.exec(p);
    if (jm) {
      const j = jobs.get(jm[1]); if (!j) return json(res, 404, { ok: false, error: 'not_found' });
      if (req.method === 'GET') return json(res, 200, { ok: true, job: publicJob(j) });
      if (req.method === 'DELETE') { if (j.status === 'queued') { j.status = 'cancelled'; j.endedAt = Date.now(); saveJob(j); } else if (j.status === 'running') j.controller.abort(); return json(res, 200, { ok: true, job: publicJob(j) }); }
    }
    return json(res, 404, { ok: false, error: 'not_found' });
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(e => { if (!res.headersSent) json(res, 500, { ok: false, error: 'internal' }); else res.destroy(); console.error('[agent]', e.message); }); });
  server.requestTimeout = 0; server.headersTimeout = 30_000; server.keepAliveTimeout = 30_000;

  // Nettoyage : morceaux d'envoi abandonnés (> 48 h), cookies temporaires, anciens états de jobs (> 30 j)
  const sweep = () => {
    const now = Date.now();
    const walk = (d, depth = 0) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const a = path.join(d, e.name); try { if (e.isSymbolicLink()) continue; if (e.isDirectory() && depth < 6) walk(a, depth + 1); else if (e.name.endsWith('.czpart') && now - fs.statSync(a).mtimeMs > 48 * 3600e3) fs.rmSync(a, { force: true }); } catch { /* ignoré */ } } };
    walk(path.join(cfg.root, 'incoming')); walk(path.join(cfg.root, 'downloads')); walk(path.join(cfg.root, 'results')); walk(path.join(cfg.root, 'saved'));
    for (const f of fs.readdirSync(cfg.cookiesDir)) try { if (now - fs.statSync(path.join(cfg.cookiesDir, f)).mtimeMs > 6 * 3600e3) fs.rmSync(path.join(cfg.cookiesDir, f), { force: true }); } catch { /* ignoré */ }
    for (const [id, j] of jobs) if (j.endedAt && now - j.endedAt > 30 * 86400e3) { jobs.delete(id); rmrf(jobFile(id)); }
  };
  const timer = setInterval(sweep, 3600_000); timer.unref(); sweep();
  const first = setTimeout(() => scanUsage().catch(() => {}), 1500); first.unref(); const usageTimer = setInterval(() => scanUsage().catch(() => {}), 3600_000); usageTimer.unref();

  return { server, cfg, jobs, sweep, scanUsage, close: () => { clearInterval(timer); clearInterval(usageTimer); clearTimeout(first); for (const j of jobs.values()) if (j.status === 'running') j.controller?.abort(); return new Promise(r => server.close(() => r())); } };
}

// ── Lancement direct ─────────────────────────────────────────────────────────
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const bind = process.env.AGENT_BIND ?? '127.0.0.1'; const port = parseInt(process.env.AGENT_PORT ?? '8801', 10);
  if ((bind === '0.0.0.0' || bind === '::') && process.env.AGENT_ALLOW_ANY !== '1') { console.error('Refus : AGENT_BIND=0.0.0.0 expose le stockage à tout le réseau. Utilise l\'IP Tailscale.'); process.exit(2); }
  const a = createAgent();
  a.server.listen(port, bind, () => console.log(`[agent] v${VERSION} prêt sur ${bind}:${port} — racine ${a.cfg.root} — ${humanBytes(diskSpace(a.cfg.root).free)} libres`));
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => a.close().then(() => process.exit(0)));
}
