// services/tools/jobs.js — moteur de tâches d'Oracle : le TRAITEMENT se fait ici, le STOCKAGE est sur l'ASUS (via Store).
//   entrée = envoi temporaire (Oracle, effacé tout seul) ou fichier du stockage (rapatrié le temps du calcul)
//   sortie = poussée vers results/ sur l'ASUS, puis le dossier temporaire d'Oracle est TOUJOURS supprimé (succès, erreur, annulation).
// Avant de traiter : stockage joignable ? place libre sur Oracle (temp) ? place sur l'ASUS ? → erreur claire sinon, rien n'est lancé.
// Après un redémarrage : les tâches interrompues sont marquées comme telles et leurs dossiers temporaires effacés.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { run } from './exec.js';
import { toolById, toolAvailable, validateOptions, ToolError } from './index.js';
import { sniff } from './formats.js';
import { cleanRel, downMessage } from './store.js';
import { zipStream } from '../common/zipstream.js';
import { safeName, dirSize, rmrf, diskSpace, humanBytes } from '../common/safe.js';

const GB = 1024 ** 3, MB = 1024 * 1024;
const id = (n = 9) => crypto.randomBytes(n).toString('base64url');
const E = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, extra });
const today = () => new Date().toISOString().slice(0, 10);

export class JobManager {
  constructor({ dataDir, store, capacity = 2, ttlHours = 24, maxUploadGb = 20, maxTempGb = 60, maxOutputGb = 50, minFreeGb = 5, jobTimeoutMin = 240, maxPerUserQueue = 30, moduleOptions = {} } = {}) {
    this.moduleOptions = moduleOptions;
    this.dir = dataDir; this.store = store; this.capacity = capacity; this.ttl = ttlHours * 3600e3; this.maxUpload = maxUploadGb * GB; this.maxTemp = maxTempGb * GB; this.maxOutput = maxOutputGb * GB; this.minFree = minFreeGb * GB;
    this.jobTimeout = jobTimeoutMin * 60_000; this.maxQueue = maxPerUserQueue;
    for (const d of ['uploads', 'jobs', 'state', 'tmp']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });
    this.uploads = new Map(); this.jobs = new Map(); this.queue = []; this.listeners = new Set();
    this.recover(); this.sweep(true);
    this.timer = setInterval(() => this.sweep(), 10 * 60_000); this.timer.unref();
  }
  // ───────────────────────── persistance (sans aucun secret) ─────────────────────────
  persist(j) { try { const s = this.view(j, { full: true }); fs.writeFileSync(path.join(this.dir, 'state', `${j.id}.json`), JSON.stringify(s)); } catch { /* disque plein : la tâche continue */ } }
  recover() {
    const dir = path.join(this.dir, 'state'); for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith('.json')) continue; try {
        const s = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); if (!s?.id) continue;
        if (s.status === 'queued' || s.status === 'running') { s.status = 'failed'; s.error = 'Interrompu par un redémarrage du serveur : relance la tâche.'; s.endedAt = Date.now(); s.interrupted = true; }
        this.jobs.set(s.id, { ...s, controller: new AbortController(), dir: path.join(this.dir, 'jobs', s.id), restored: true }); fs.writeFileSync(path.join(dir, n), JSON.stringify(this.view(this.jobs.get(s.id), { full: true })));
      } catch { fs.rmSync(path.join(dir, n), { force: true }); }
    }
  }
  tempBytes() { return dirSize(path.join(this.dir, 'uploads')) + dirSize(path.join(this.dir, 'jobs')) + dirSize(path.join(this.dir, 'tmp')); }

  // ───────────────────────── envois par morceaux, reprenables ─────────────────────────
  startUpload(rawName, size) {
    size = Number(size); if (!Number.isFinite(size) || size <= 0) throw E('Taille du fichier manquante.', 411);
    if (size > this.maxUpload) throw E(`Fichier trop gros (maximum ${humanBytes(this.maxUpload)}).`, 413);
    if (this.tempBytes() + size > this.maxTemp) throw E('Espace de travail du serveur plein : attends la fin des tâches ou supprime des envois.', 507);
    if (diskSpace(this.dir).free - this.minFree < size) throw E('Plus assez de place sur le disque du serveur.', 507);
    const name = safeName(rawName, 'fichier'); const uid = id(); const dir = path.join(this.dir, 'uploads', uid); fs.mkdirSync(dir, { recursive: true });
    const up = { id: uid, name, base: path.basename(name, path.extname(name)), ext: path.extname(name).slice(1).toLowerCase(), size, received: 0, done: false, path: path.join(dir, name), part: path.join(dir, `${name}.part`), at: Date.now() };
    fs.closeSync(fs.openSync(up.part, 'w')); this.uploads.set(uid, up); return this.viewUpload(up);
  }
  viewUpload(u) { return { id: u.id, name: u.name, size: u.size, received: u.received, done: u.done }; }
  uploadStatus(uid) { const u = this.uploads.get(uid); if (!u) throw E('Envoi introuvable (expiré ?).', 404); return this.viewUpload(u); }
  /** Reçoit un morceau à l'offset annoncé (doit égaler ce qui est déjà reçu : sinon le client reprend au bon endroit). */
  async appendChunk(uid, offset, req) {
    const u = this.uploads.get(uid); if (!u) throw E('Envoi introuvable (expiré ?).', 404); if (u.done) return this.viewUpload(u); if (u.busy) throw E('Un morceau est déjà en cours.', 409);
    if (offset !== u.received) throw E('Décalage inattendu : reprise au bon endroit.', 409, { received: u.received });
    const len = Number(req.headers['content-length']); if (!Number.isFinite(len) || len <= 0 || u.received + len > u.size) throw E('Morceau invalide.', 400);
    u.busy = true; u.at = Date.now();
    try {
      await new Promise((resolve, reject) => { const ws = fs.createWriteStream(u.part, { flags: 'r+', start: offset }); let n = 0; req.on('data', c => { n += c.length; if (n > len) { ws.destroy(); reject(E('Morceau trop long.', 400)); } }); req.on('error', reject); req.on('aborted', () => reject(E('Envoi interrompu.', 400))); ws.on('error', reject); ws.on('finish', () => (n === len ? resolve() : reject(E('Morceau incomplet.', 400)))); req.pipe(ws); });
      u.received += len;
      if (u.received === u.size) { fs.renameSync(u.part, u.path); u.done = true; }
    } catch (e) { try { fs.truncateSync(u.part, u.received); } catch { /* ok */ } throw e.status ? e : E('Envoi interrompu, reprise possible.', 400, { received: u.received }); }
    finally { u.busy = false; }
    return this.viewUpload(u);
  }
  takeUpload(uid) { const u = this.uploads.get(uid); if (!u) throw E('Envoi introuvable (expiré ?).', 404); if (!u.done) throw E('Envoi incomplet.', 409); return { id: u.id, name: u.name, size: u.size, path: u.path }; }
  removeUpload(uid) { const u = this.uploads.get(uid); if (!u) return false; rmrf(path.dirname(u.path)); this.uploads.delete(uid); return true; }

  // ───────────────────────── tâches ─────────────────────────
  /** inputs : [{upload:id}] ou [{rel:'saved/…'}] — dans l'ordre voulu. */
  async submit(toolId, inputs, rawOpts, { label, consume = true, batch = null, bundle = false } = {}) {
    const tool = toolById(toolId); if (!tool) throw E('Outil inconnu.', 404);
    if (!toolAvailable(tool)) throw E(`Cet outil n'est pas installé sur le serveur (${(tool.needs ?? []).join(', ')}).`, 503);
    const refs = Array.isArray(inputs) ? inputs.slice(0, 5000) : []; const list = [];
    for (const r of refs) {
      if (r?.upload) { const u = this.uploads.get(String(r.upload)); if (!u || !u.done || !fs.existsSync(u.path)) throw E('Un fichier envoyé a expiré ou n\'est pas terminé : renvoie-le.', 410); list.push({ kind: 'upload', id: u.id, name: u.name, size: u.size, path: u.path }); }
      else if (r?.rel) { const rel = cleanRel(r.rel); const st = await this.store.stat(rel).catch(e => { throw E(e.message, e.status ?? 502); }); if (!st.exists) throw E(`« ${path.basename(rel)} » est introuvable dans le stockage.`, 404); list.push({ kind: 'store', id: id(5), rel, name: path.basename(rel), size: st.size }); }
      else throw E('Entrée invalide.', 400);
    }
    if (!tool.noUpload) {
      if (list.length < tool.min) throw E(`Cet outil demande au moins ${tool.min} fichier(s).`, 400); if (list.length > tool.max) throw E(`Cet outil accepte au maximum ${tool.max} fichier(s).`, 400);
      const ext = (f) => path.extname(f.name).slice(1).toLowerCase(); const bad = list.find(f => !tool.accepts.includes('*') && !tool.accepts.includes(ext(f)) && !(tool.acceptsKinds && f.kind === 'upload' && tool.acceptsKinds.includes(sniff(f.path, f.name).kind)));
      if (bad && !tool.acceptsKinds) throw E(`« ${bad.name} » : format non accepté (${tool.accepts.map(x => '.' + x).join(' ')}).`, 400);
    }
    let opts; try { opts = validateOptions(tool.options, rawOpts); } catch (e) { throw E(e.message, 400); }
    if (this.queue.length + [...this.jobs.values()].filter(j => j.status === 'running').length >= this.maxQueue) throw E('File d\'attente pleine, réessaie dans un moment.', 429);
    const jid = id(); const dir = path.join(this.dir, 'jobs', jid);
    const job = { id: jid, tool: tool.id, toolName: tool.name, label: label ? String(label).slice(0, 80) : '', batch: batch ? String(batch) : null, bundle: !!bundle, status: 'queued', phase: 'queued', consume: !!consume, createdAt: Date.now(), message: 'En attente…', percent: null, files: [], items: [], error: null, resultDir: null, dir, outDir: path.join(dir, 'out'), workDir: path.join(dir, 'work'), inDir: path.join(dir, 'in'),
      inputList: list, opts, weight: tool.heavy ? 2 : 1, expand: tool.expand ?? 1.5, controller: new AbortController(), inputNames: list.map(f => f.name), kept: false };
    this.jobs.set(jid, job); this.queue.push(job); this.persist(job); this.emit(job); setImmediate(() => this.pump()); return this.view(job);
  }
  load() { return [...this.jobs.values()].filter(j => j.status === 'running').reduce((s, j) => s + j.weight, 0); }
  pump() { while (this.queue.length) { const j = this.queue[0]; if (j.status !== 'queued') { this.queue.shift(); continue; } if (this.load() > 0 && this.load() + j.weight > this.capacity) break; this.queue.shift(); this.execute(j).catch(e => console.error('[tools] execute', e)); } }
  emit(j) { for (const l of this.listeners) try { l(this.view(j)); } catch { /* ok */ } }
  setPhase(j, phase, message, percent = null) { j.phase = phase; j.message = message; j.percent = percent; this.emit(j); }

  /** Vérifications AVANT de commencer : rien n'est lancé si l'un échoue. */
  async preflight(job) {
    const storeIn = job.inputList.filter(f => f.kind === 'store'); const inBytes = job.inputList.reduce((s, f) => s + f.size, 0); const need = Math.ceil(inBytes * (1 + job.expand)) + 200 * MB;
    if (need > this.maxTemp) throw new ToolError(`Trop volumineux pour l'espace de travail (besoin d'environ ${humanBytes(need)}, maximum ${humanBytes(this.maxTemp)}).`);
    const free = diskSpace(this.dir).free - this.minFree; if (free < need - storeIn.reduce((s, f) => s + 0, 0) && free < need) throw new ToolError(`Pas assez de place temporaire sur Oracle (besoin d'environ ${humanBytes(need)}, disponible ${humanBytes(Math.max(0, free))}).`);
    const s = await this.store.ready(); if (!s.up) throw new ToolError(`${downMessage(s)} La tâche n'a pas été lancée (rien n'est perdu).`);
    const outEstimate = Math.ceil(inBytes * Math.max(1, job.expand > 1.5 ? 1 : 1.2)); if (s.usable != null && s.usable < Math.min(outEstimate, this.maxOutput)) throw new ToolError(`Pas assez de place sur l'ASUS (disponible ${humanBytes(s.usable)}, besoin d'environ ${humanBytes(outEstimate)}).`);
  }
  async execute(job) {
    const tool = toolById(job.tool); job.status = 'running'; job.startedAt = Date.now(); const ctl = job.controller; this.setPhase(job, 'preflight', 'Vérifications…'); this.persist(job);
    const timer = setTimeout(() => { job.timedOut = true; ctl.abort(); }, this.jobTimeout);
    let watch;
    try {
      await this.preflight(job);
      for (const d of [job.outDir, job.workDir, job.inDir]) fs.mkdirSync(d, { recursive: true });
      // 1) rapatrier les fichiers du stockage (les envois temporaires sont déjà sur Oracle)
      const inputs = []; let k = 0; const total = job.inputList.filter(f => f.kind === 'store').length;
      for (const f of job.inputList) {
        let p = f.path;
        if (f.kind === 'store') { this.setPhase(job, 'fetch', `Récupération depuis l'ASUS (${++k}/${total}) : ${f.name}`); const dest = path.join(job.inDir, `${inputs.length}_${safeName(f.name)}`); await this.store.pull(f.rel, dest, { signal: ctl.signal, onProgress: ({ sent, total: t }) => { if (t) job.percent = Math.round(sent / t * 100); } }); p = dest; }
        const ext = path.extname(f.name).slice(1).toLowerCase(); const sn = sniff(p, f.name);
        inputs.push({ id: f.id, name: f.name, base: path.basename(f.name, path.extname(f.name)), ext, path: p, size: f.size, rel: f.name, fromStore: f.kind === 'store', storeRel: f.kind === 'store' ? f.rel : null, format: sn.format, kind: sn.kind, mismatch: sn.mismatch });
      }
      // 2) traitement (limites : durée, taille de sortie, disque)
      this.setPhase(job, 'run', 'Traitement…');
      watch = setInterval(() => { if (dirSize(job.outDir) > this.maxOutput || diskSpace(this.dir).free < this.minFree / 2) { job.error = 'Sortie trop volumineuse ou disque presque plein : tâche arrêtée.'; ctl.abort(); } }, 5000);
      job.meta = job.meta ?? {}; const ctx = { moduleOptions: this.moduleOptions ?? {}, meta: job.meta, store: this.store, inputs, opts: job.opts, outDir: job.outDir, workDir: job.workDir, signal: ctl.signal, abort: () => ctl.abort(), jobId: job.id,
        report: (msg, pct) => { job.message = String(msg).slice(0, 400); if (pct != null) job.percent = Math.round(pct); this.emit(job); },
        item: (it) => { job.items.push({ name: String(it.name).slice(0, 200), status: it.status ?? 'ok', inSize: it.inSize ?? null, outSize: it.outSize ?? null, note: it.note ? String(it.note).slice(0, 300) : '' }); },
        exec: (cmd, args, o = {}) => run(cmd, args, { signal: ctl.signal, ...o, cwd: o.cwd ?? job.workDir, timeoutMs: o.timeoutMs ?? this.jobTimeout }),
        freeBytes: () => Math.max(0, Math.min(this.maxOutput, diskSpace(this.dir).free - this.minFree)), diskFree: () => Math.max(0, diskSpace(this.dir).free - this.minFree) };
      await tool.run(ctx);
      if (job.bundle) await this.bundleOutputs(job);
      const outs = this.listOutputs(job);
      if (!outs.length && !job.meta?.keepEmpty) { const bad = job.items.find(i => i.status === 'failed'); if (bad || !job.items.length) throw new ToolError(bad?.note ?? 'Aucun fichier produit.'); job.status = 'done'; job.phase = 'done'; job.percent = 100; job.message = 'Rien à produire : tous les fichiers ont été laissés tels quels (voir le détail).'; return; }
      clearInterval(watch); watch = null; rmrf(job.workDir); rmrf(job.inDir);                    // libère de la place avant l'envoi
      // 3) envoi vers l'ASUS
      await this.saveResults(job, outs); if (tool.after) { this.setPhase(job, 'finish', 'Finalisation…'); await tool.after({ job, store: this.store, meta: job.meta, report: (m) => { job.message = m; } }); }
      job.status = job.items.some(i => i.status === 'failed') ? 'done' : 'done'; job.message = job.items.some(i => i.status === 'failed') ? `Terminé avec ${job.items.filter(i => i.status === 'failed').length} erreur(s)` : (job.message && job.phase !== 'save' ? job.message : 'Terminé'); job.percent = 100; job.phase = 'done';
    } catch (e) {
      job.files = job.files?.length ? job.files : []; const aborted = ctl.signal.aborted;
      if (aborted && !job.error) job.error = job.timedOut ? 'Tâche trop longue : arrêtée.' : 'Annulé.';
      if (!job.error) { job.error = e.user || e.status ? e.message : 'Erreur interne pendant le traitement.'; if (!e.user && !e.status) console.error(`[tools] ${job.tool}:`, e); }
      job.status = aborted && !job.timedOut && job.error === 'Annulé.' ? 'cancelled' : 'failed'; job.phase = job.status;
    } finally {
      clearTimeout(timer); if (watch) clearInterval(watch); job.endedAt = Date.now(); rmrf(job.workDir); rmrf(job.inDir);
      if (!job.kept) rmrf(job.dir);                                                                  // rien ne reste sur Oracle (sauf si l'envoi vers l'ASUS a échoué : voir « kept »)
      for (const f of job.inputList) if (f.kind === 'upload' && job.consume && job.status === 'done') this.removeUpload(f.id);   // un envoi réussi est libéré tout de suite (en cas d'échec il reste, pour pouvoir réessayer, jusqu'au TTL)
      this.persist(job); this.emit(job); this.pump();
    }
  }
  /** « Assembler en un seul résultat » : tous les fichiers produits sont regroupés dans UN zip (sans recompression, streaming, RAM constante). */
  async bundleOutputs(job) {
    const outs = this.listOutputs(job); if (outs.length < 2) return;
    const total = outs.reduce((s, f) => s + f.size, 0); if (diskSpace(this.dir).free - this.minFree < total * 1.05) throw new ToolError('Pas assez de place temporaire pour assembler les résultats : désactive « Assembler en un seul zip ».');
    this.setPhase(job, 'bundle', `Assemblage de ${outs.length} fichiers en un seul zip…`); const tmp = path.join(job.dir, 'bundle'); fs.mkdirSync(tmp, { recursive: true }); const zipPath = path.join(tmp, 'resultats.zip'); const ws = fs.createWriteStream(zipPath);
    try {
      const entries = outs.map(f => ({ name: f.name, mtime: fs.statSync(f.abs).mtimeMs, open: () => fs.createReadStream(f.abs) }));
      for await (const chunk of zipStream(entries, { signal: job.controller.signal })) { if (!ws.write(chunk)) await new Promise(r => ws.once('drain', r)); }
      await new Promise((res, rej) => { ws.end(); ws.on('finish', res); ws.on('error', rej); });
    } catch (e) { ws.destroy(); throw e; }
    for (const f of outs) fs.rmSync(f.abs, { force: true });
    for (const e of fs.readdirSync(job.outDir)) rmrf(path.join(job.outDir, e));
    fs.renameSync(zipPath, path.join(job.outDir, 'resultats.zip')); rmrf(tmp);
  }
  listOutputs(job) {
    const out = []; const walk = (d, rel) => { let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { if (e.isSymbolicLink() || e.name.startsWith('.')) continue; const p = path.join(d, e.name); if (e.isDirectory() && rel.split('/').length < 8) walk(p, `${rel}${e.name}/`); else if (e.isFile() && out.length < 5000) out.push({ name: `${rel}${e.name}`, size: fs.statSync(p).size, abs: p }); } };
    walk(job.outDir, ''); return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  /** Pousse les sorties vers results/<date>_<outil>_<id>/ ; en cas d'échec, les garde sur Oracle (durée limitée) pour « réessayer l'envoi ». */
  async saveResults(job, outs = this.listOutputs(job)) {
    const dir = job.resultDir ?? `results/${today()}_${job.tool}_${job.id.slice(0, 6)}`; job.resultDir = dir; const done = new Set(job.files.map(f => f.name)); const total = outs.reduce((s, f) => s + f.size, 0); let sent = outs.filter(f => done.has(f.name)).reduce((s, f) => s + f.size, 0);
    try {
      for (const f of outs) {
        if (done.has(f.name)) continue; this.setPhase(job, 'save', `Envoi vers l'ASUS : ${f.name}`, total ? Math.round(sent / total * 100) : null);
        const rel = cleanRel(`${dir}/${f.name.split('/').map(s => safeName(s)).join('/')}`);
        await this.store.push(f.abs, rel, { overwrite: false, signal: job.controller.signal, onProgress: ({ sent: s }) => { job.percent = total ? Math.round((sent + s) / total * 100) : null; } });
        sent += f.size; job.files.push({ name: f.name, size: f.size, rel });
      }
      job.kept = false; if (fs.existsSync(job.outDir)) rmrf(job.outDir);
    } catch (e) {
      if (job.controller.signal.aborted) throw e;
      job.kept = true; job.keptUntil = Date.now() + this.ttl;                                         // résultat gardé sur Oracle, envoi relançable
      throw new ToolError(`Traitement terminé mais l'envoi vers l'ASUS a échoué (${e.message}). Le résultat est conservé ${Math.round(this.ttl / 3600e3)} h sur Oracle : utilise « Réessayer l'envoi ».`);
    }
  }
  async resave(jid) {
    const j = this.jobs.get(jid); if (!j || !j.kept || !fs.existsSync(j.outDir)) throw E('Rien à renvoyer.', 404); if (j.status === 'running') throw E('Déjà en cours.', 409);
    j.controller = new AbortController(); j.status = 'running'; j.error = null; try { await this.saveResults(j); j.status = 'done'; j.phase = 'done'; j.message = 'Terminé'; j.percent = 100; j.endedAt = Date.now(); rmrf(j.dir); } catch (e) { j.status = 'failed'; j.error = e.message; }
    this.persist(j); this.emit(j); return this.view(j);
  }

  view(j, { full = false } = {}) {
    const v = { id: j.id, batch: j.batch ?? null, tool: j.tool, toolName: j.toolName, label: j.label ?? '', status: j.status, phase: j.phase, message: j.message, percent: j.percent, error: j.error, files: j.files ?? [], items: j.items ?? [], resultDir: j.resultDir ?? null, kept: !!j.kept, interrupted: !!j.interrupted,
      createdAt: j.createdAt, startedAt: j.startedAt ?? null, endedAt: j.endedAt ?? null, inputs: j.inputNames ?? [], totalSize: (j.files ?? []).reduce((s, f) => s + f.size, 0) };
    if (full) { v.keptUntil = j.keptUntil ?? null; }
    return v;
  }
  list() { return [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, 80).map(j => this.view(j)); }
  get(jid) { return this.jobs.get(jid) ?? null; }
  /** Mode lots : UN travail indépendant par fichier (un échec n'arrête pas les autres), suivi groupé. Refusé pour les outils qui assemblent plusieurs fichiers en un seul résultat. */
  async submitBatch(toolId, inputs, rawOpts, { label, consume = true } = {}) {
    const tool = toolById(toolId); if (!tool) throw E('Outil inconnu.', 404);
    if (tool.combine || tool.noUpload || tool.min > 1) throw E('Cet outil assemble les fichiers en un seul résultat : le mode lots n\'a pas de sens ici.', 400);
    const refs = Array.isArray(inputs) ? inputs : []; if (refs.length < 1) throw E('Aucun fichier.', 400); if (refs.length > 100) throw E('Lot limité à 100 fichiers.', 400);
    const active = [...this.jobs.values()].filter(j => ['queued', 'running'].includes(j.status)).length; if (active + refs.length > this.maxQueue) throw E(`File d'attente trop chargée : ${refs.length} fichier(s) demandés, ${Math.max(0, this.maxQueue - active)} place(s) libre(s). Rien n'a été lancé.`, 429);
    const bid = id(); const jobs = []; const rejected = [];
    for (const r of refs) { try { jobs.push(await this.submit(toolId, [r], rawOpts, { label, consume, batch: bid })); } catch (e) { rejected.push({ name: r?.name ?? r?.rel ?? r?.upload ?? '?', error: e.message }); } }
    if (!jobs.length) throw E(rejected[0]?.error ?? 'Lot refusé.', 400, { rejected });
    return { id: bid, tool: tool.id, total: refs.length, jobs, rejected };
  }
  batchView(bid) {
    const jobs = [...this.jobs.values()].filter(j => j.batch === bid); if (!jobs.length) return null; const c = { queued: 0, running: 0, done: 0, failed: 0, cancelled: 0, skipped: 0 }; for (const j of jobs) { const k = j.status === 'done' && !(j.files ?? []).length ? 'skipped' : j.status; c[k] = (c[k] ?? 0) + 1; }   // « skipped » = terminé mais rien produit (format non reconnu, déjà compressé…)
    const fin = jobs.length - c.queued - c.running; const bad = c.failed + c.cancelled + c.skipped; const pct = Math.round(jobs.reduce((s, j) => s + (['done', 'failed', 'cancelled'].includes(j.status) ? 100 : (j.percent ?? 0)), 0) / jobs.length);
    return { id: bid, total: jobs.length, counts: c, finished: fin, percent: pct, status: fin === jobs.length ? (bad ? (c.done ? 'partial' : 'failed') : 'done') : 'running', jobs: jobs.sort((a, b) => a.createdAt - b.createdAt).map(j => this.view(j)) };
  }
  cancelBatch(bid) { let n = 0; for (const j of this.jobs.values()) if (j.batch === bid && ['queued', 'running'].includes(j.status)) { this.cancel(j.id); n++; } return n; }
  cancel(jid) { const j = this.jobs.get(jid); if (!j) return false; if (j.status === 'queued') { j.status = 'cancelled'; j.error = 'Annulé.'; j.endedAt = Date.now(); rmrf(j.dir); this.persist(j); this.emit(j); } else if (j.status === 'running') j.controller.abort(); return true; }
  /** Retire la tâche de la liste (les résultats déjà sur l'ASUS restent : ils se suppriment dans « Mes fichiers »). */
  remove(jid) { const j = this.jobs.get(jid); if (!j) return false; if (j.status === 'running') { j.controller.abort(); return true; } rmrf(j.dir); this.jobs.delete(jid); fs.rmSync(path.join(this.dir, 'state', `${jid}.json`), { force: true }); return true; }
  /** Sortie encore sur Oracle (envoi raté) — chemin sûr. */
  keptOutputPath(jid, rel) {
    const j = this.jobs.get(jid); if (!j?.kept || !/^[^\0]{1,400}$/.test(rel) || rel.split('/').some(s => s === '..' || s === '')) return null;
    const p = path.join(j.outDir, rel); try { const real = fs.realpathSync(p); return real.startsWith(fs.realpathSync(j.outDir) + path.sep) && fs.statSync(real).isFile() ? real : null; } catch { return null; }
  }
  /** Efface ce qui a dépassé la durée de conservation + tout orphelin (reste d'un plantage). */
  sweep(startup = false) {
    const now = Date.now();
    for (const [k, u] of this.uploads) if (now - u.at > this.ttl && !u.busy) { rmrf(path.dirname(u.path)); this.uploads.delete(k); }
    for (const [k, j] of this.jobs) {
      if (j.status === 'running' || j.status === 'queued') continue;
      if (j.kept && j.keptUntil && now > j.keptUntil) { j.kept = false; rmrf(j.dir); j.error = (j.error ?? '') + ' (résultat temporaire effacé)'; this.persist(j); }
      if (j.endedAt && now - j.endedAt > this.ttl * 7) { rmrf(j.dir); this.jobs.delete(k); fs.rmSync(path.join(this.dir, 'state', `${k}.json`), { force: true }); }
    }
    for (const sub of ['uploads', 'jobs']) { const base = path.join(this.dir, sub); let names = []; try { names = fs.readdirSync(base); } catch { /* absent */ } for (const n of names) {
      const p = path.join(base, n); const j = this.jobs.get(n); const known = sub === 'uploads' ? this.uploads.has(n) : !!(j && (j.status === 'running' || j.status === 'queued' || j.kept));
      try { const age = now - fs.statSync(p).mtimeMs; if (!known && (startup || age > 3600e3)) rmrf(p); } catch { /* disparu */ } } }
    const tmp = path.join(this.dir, 'tmp'); try { for (const n of fs.readdirSync(tmp)) { const p = path.join(tmp, n); if (startup || now - fs.statSync(p).mtimeMs > 3600e3) rmrf(p); } } catch { /* ok */ }
  }
  stop() { clearInterval(this.timer); for (const j of this.jobs.values()) if (j.status === 'running') j.controller.abort(); }
}
