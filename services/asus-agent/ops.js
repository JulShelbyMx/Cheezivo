// services/asus-agent/ops.js — opérations LÉGÈRES exécutées sur le stockage (renommer, SHA-256, doublons, découper, recoller, taille).
// Rien ne quitte l'ASUS : seul le résultat voyage. Une seule opération à la fois (file de 4 max), annulables, jamais d'écrasement,
// dossiers cachés (.jobs, .tmp, .tools-data…) inaccessibles, tout reste dans la racine.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveInside, safeName, dirSize } from '../common/safe.js';

export class OpError extends Error { constructor(status, code, extra = {}) { super(code); this.status = status; this.code = code; this.extra = extra; } }
const MB = 1024 * 1024;

export function createOps(root) {
  const rootReal = () => fs.realpathSync(root);
  const relOf = (abs) => path.relative(rootReal(), abs).split(path.sep).join('/');
  /** Chemin sûr : dans la racine, jamais un dossier caché au premier niveau, jamais la racine elle-même. */
  const sure = (rel, { mustExist = true } = {}) => {
    const abs = resolveInside(root, String(rel ?? '')); if (!abs || abs === rootReal()) throw new OpError(400, 'invalid_path');
    if (relOf(abs).split('/')[0].startsWith('.')) throw new OpError(403, 'protected');
    if (mustExist) { let st; try { st = fs.lstatSync(abs); } catch { throw new OpError(404, 'not_found'); } if (st.isSymbolicLink()) throw new OpError(400, 'invalid_path'); }
    return abs;
  };
  const okName = (n) => { if (n !== safeName(n) || n.endsWith('.czpart')) throw new OpError(400, 'invalid_name', { name: n }); return n; };
  const sha = (abs, signal) => new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); const s = fs.createReadStream(abs, { highWaterMark: 1 * MB });
    const stop = () => { s.destroy(); reject(new OpError(499, 'cancelled')); }; if (signal?.aborted) return stop(); signal?.addEventListener('abort', stop, { once: true });
    s.on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
  const files = (abs, out = [], depth = 0) => { for (const e of fs.readdirSync(abs, { withFileTypes: true })) { if (e.name.startsWith('.') || e.name.endsWith('.czpart') || e.isSymbolicLink()) continue; const p = path.join(abs, e.name); if (e.isDirectory() && depth < 12) files(p, out, depth + 1); else if (e.isFile()) { out.push(p); if (out.length > 50000) throw new OpError(413, 'too_many_files'); } } return out; };

  const handlers = {
    /** Renomme / déplace plusieurs éléments d'un coup. Refus global si une cible existe déjà (hors éléments renommés eux-mêmes). Les échanges A↔B passent par des noms temporaires. */
    async renameMany({ items }) {
      if (!Array.isArray(items) || !items.length || items.length > 5000) throw new OpError(400, 'invalid_items');
      const plan = items.map(i => { const from = sure(i.from); const to = sure(i.to, { mustExist: false }); okName(path.basename(to)); return { from, to }; });
      const froms = new Set(plan.map(p => p.from)), tos = new Set();
      for (const p of plan) { if (tos.has(p.to)) throw new OpError(409, 'duplicate_target', { to: relOf(p.to) }); tos.add(p.to); if (fs.existsSync(p.to) && !froms.has(p.to)) throw new OpError(409, 'exists', { to: relOf(p.to) }); if (p.to.startsWith(p.from + path.sep)) throw new OpError(400, 'invalid_path'); }
      const todo = plan.filter(p => p.from !== p.to); const tmp = [];
      for (const [i, p] of todo.entries()) { const t = path.join(path.dirname(p.from), `.czren-${process.pid}-${i}-${crypto.randomBytes(3).toString('hex')}`); fs.renameSync(p.from, t); tmp.push(t); }
      let done = 0; try { for (const [i, p] of todo.entries()) { fs.mkdirSync(path.dirname(p.to), { recursive: true }); fs.renameSync(tmp[i], p.to); done++; } }
      catch (e) { for (let i = done; i < todo.length; i++) { try { fs.renameSync(tmp[i], todo[i].from); } catch { /* meilleur effort */ } } throw new OpError(500, 'rename_failed', { message: e.code }); }
      return { renamed: todo.length };
    },
    async mkdir({ rel }) { const a = sure(rel, { mustExist: false }); fs.mkdirSync(a, { recursive: true }); return { rel: relOf(a) }; },
    async sha256({ rel }, signal) { const a = sure(rel); const st = fs.statSync(a); if (!st.isFile()) throw new OpError(400, 'not_a_file'); return { sha256: await sha(a, signal), size: st.size }; },
    async du({ rel }) { const a = sure(rel); return { bytes: fs.statSync(a).isDirectory() ? dirSize(a) : fs.statSync(a).size }; },
    /** Doublons : on regroupe par taille puis on ne calcule le SHA-256 que pour les tailles identiques. Ne supprime rien. */
    async dupes({ dir, minBytes = 1 }, signal) {
      const base = sure(dir); if (!fs.statSync(base).isDirectory()) throw new OpError(400, 'not_a_dir');
      const bySize = new Map(); for (const f of files(base)) { const s = fs.statSync(f).size; if (s >= Math.max(1, Number(minBytes) || 1)) (bySize.get(s) ?? bySize.set(s, []).get(s)).push(f); }
      const groups = []; let hashed = 0;
      for (const [size, list] of bySize) { if (list.length < 2) continue; const byHash = new Map(); for (const f of list) { if (signal?.aborted) throw new OpError(499, 'cancelled'); const h = await sha(f, signal); hashed += size; (byHash.get(h) ?? byHash.set(h, []).get(h)).push(relOf(f)); } for (const [hash, fl] of byHash) if (fl.length > 1) groups.push({ size, sha256: hash, files: fl.sort() }); }
      groups.sort((a, b) => b.size * (b.files.length - 1) - a.size * (a.files.length - 1));
      return { groups: groups.slice(0, 2000), wasted: groups.reduce((s, g) => s + g.size * (g.files.length - 1), 0), scanned: [...bySize.values()].reduce((s, l) => s + l.length, 0) };
    },
    /** Découpe en volumes <nom>.part001, .part002… à côté du fichier (refus si l'un existe déjà). */
    async split({ rel, partMB }, signal) {
      const a = sure(rel); const st = fs.statSync(a); if (!st.isFile()) throw new OpError(400, 'not_a_file');
      const part = Math.floor(Number(partMB) * MB); if (!(part >= 1 * MB)) throw new OpError(400, 'invalid_size'); const n = Math.ceil(st.size / part); if (n < 2) throw new OpError(400, 'too_small'); if (n > 5000) throw new OpError(400, 'too_many_parts', { parts: n });
      const names = Array.from({ length: n }, (_, i) => `${a}.part${String(i + 1).padStart(3, '0')}`); okName(path.basename(names[0]));
      for (const t of names) if (fs.existsSync(t)) throw new OpError(409, 'exists', { to: relOf(t) });
      const fd = fs.openSync(a, 'r'); const made = [];
      try {
        for (const [i, t] of names.entries()) {
          if (signal?.aborted) throw new OpError(499, 'cancelled'); const tmp = `${t}.czpart`; const out = fs.openSync(tmp, 'w'); let left = Math.min(part, st.size - i * part), pos = i * part; const buf = Buffer.allocUnsafe(4 * MB);
          while (left > 0) { const r = fs.readSync(fd, buf, 0, Math.min(buf.length, left), pos); if (!r) break; fs.writeSync(out, buf, 0, r); left -= r; pos += r; await new Promise(r2 => setImmediate(r2)); }
          fs.closeSync(out); fs.renameSync(tmp, t); made.push(t);
        }
      } catch (e) { for (const t of [...made, ...names.map(x => `${x}.czpart`)]) fs.rmSync(t, { force: true }); throw e; } finally { fs.closeSync(fd); }
      return { parts: names.map(relOf), sizes: names.map(t => fs.statSync(t).size) };
    },
    /** Recolle des volumes (ordre = ordre de la liste) dans `to`, qui ne doit pas exister. Les volumes ne sont pas supprimés. */
    async join({ parts, to }, signal) {
      if (!Array.isArray(parts) || parts.length < 2 || parts.length > 5000) throw new OpError(400, 'invalid_items'); const src = parts.map(p => sure(p)); const dst = sure(to, { mustExist: false }); okName(path.basename(dst));
      if (fs.existsSync(dst)) throw new OpError(409, 'exists', { to: relOf(dst) }); const tmp = `${dst}.czpart`; fs.mkdirSync(path.dirname(dst), { recursive: true }); const out = fs.openSync(tmp, 'w'); const buf = Buffer.allocUnsafe(4 * MB);
      try { for (const s of src) { const fd = fs.openSync(s, 'r'); try { let r; while ((r = fs.readSync(fd, buf, 0, buf.length, null)) > 0) { if (signal?.aborted) throw new OpError(499, 'cancelled'); fs.writeSync(out, buf, 0, r); await new Promise(r2 => setImmediate(r2)); } } finally { fs.closeSync(fd); } } fs.closeSync(out); fs.renameSync(tmp, dst); }
      catch (e) { try { fs.closeSync(out); } catch { /* déjà fermé */ } fs.rmSync(tmp, { force: true }); throw e; }
      return { rel: relOf(dst), size: fs.statSync(dst).size };
    },
    /** Suppression d'un sous-dossier de résultats (usage interne de Cheezivo Tools) : seulement results/<nom> ou saved/<nom>, récursif. */
    async removeTree({ rel }) { const a = sure(rel); const parts = relOf(a).split('/'); if (!['results', 'saved'].includes(parts[0]) || parts.length < 2) throw new OpError(403, 'protected'); fs.rmSync(a, { recursive: true, force: true }); return { removed: true }; },
  };

  // Une seule opération à la fois (ASUS modeste), file d'attente de 4 maximum.
  let busy = false; const waiting = [];
  async function exec(op, args, signal) {
    const h = handlers[op === 'rename' ? 'renameMany' : op]; if (!h) throw new OpError(400, 'unknown_op');
    if (waiting.length >= 4) throw new OpError(429, 'busy');
    if (busy) await new Promise((r, j) => { const w = { r, j }; waiting.push(w); signal?.addEventListener('abort', () => { const i = waiting.indexOf(w); if (i >= 0) { waiting.splice(i, 1); j(new OpError(499, 'cancelled')); } }, { once: true }); });
    else busy = true;                       // sinon : le témoin est passé directement à l'opération suivante (busy reste vrai)
    try { return await h(args, signal); } finally { const n = waiting.shift(); if (n) n.r(); else busy = false; }
  }
  return { exec, names: Object.keys(handlers) };
}
