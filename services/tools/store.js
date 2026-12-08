// services/tools/store.js — où vivent les fichiers (entrées longue durée et RÉSULTATS) : sur l'ASUS (via l'agent existant) ou, sans ASUS, dans un dossier local.
// Même interface pour les deux : le moteur de tâches ne sait pas où il écrit. Oracle ne garde que des fichiers TEMPORAIRES.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as A from '../common/asus-client.js';
import { createOps, OpError } from '../asus-agent/ops.js';
import { resolveInside, diskSpace, dirSize, rmrf, safeName } from '../common/safe.js';

export const TOP = ['results', 'saved', 'incoming', 'downloads'];
export const downMessage = (s) => ({ timeout: 'Le stockage ASUS met trop longtemps à répondre (agent occupé ou réseau Tailscale lent). Réessaie dans un instant.', unreachable: 'Le stockage ASUS est injoignable (ASUS éteint, Tailscale déconnecté ou agent arrêté).', down: 'Le stockage ASUS est injoignable (plusieurs échecs récents, nouvel essai automatique dans moins d\'une minute).', disabled: 'Le stockage ASUS n\'est pas configuré (ASUS_URL / ASUS_TOKEN).', agent_outdated: 'L\'agent ASUS est trop ancien pour cette version : relance deploy/asus/install-asus.sh sur l\'ASUS.', unauthorized: 'Le jeton ASUS est refusé : ASUS_TOKEN ne correspond pas à AGENT_TOKEN.' }[s?.reason] ?? (s?.httpStatus === 401 || s?.httpStatus === 403 ? 'Le jeton ASUS est refusé : ASUS_TOKEN ne correspond pas à AGENT_TOKEN.' : `Le stockage ASUS ne répond pas correctement${s?.reason ? ` (${s.reason})` : ''}.`));
export class StoreError extends Error { constructor(code, message, status = 500, extra = {}) { super(message ?? code); this.code = code; this.status = status; this.extra = extra; } }
const MB = 1024 * 1024;

/** Chemin relatif propre : sous un dossier visible, sans « .. » ni segment caché. */
export function cleanRel(rel, { allowTop = false } = {}) {
  const r = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const seg = r.split('/'); if (!r || r.length > 900 || r.includes('\0') || seg.some(x => x === '' || x === '..' || x === '.' || x.startsWith('.') || x.endsWith('.czpart')) || !TOP.includes(seg[0]) || (!allowTop && seg.length < 2)) throw new StoreError('invalid_path', 'Chemin invalide.', 400);
  return r;
}
const mapAsus = (e) => { if (e instanceof StoreError) return e; const st = e.status || 0; const code = e.code ?? 'storage'; const msgs = { unreachable: 'Le stockage ASUS est injoignable.', down: 'Le stockage ASUS est injoignable.', not_found: 'Fichier introuvable.', exists: 'Ce nom existe déjà.', integrity: 'Contrôle d\'intégrité échoué pendant le transfert.', protected: 'Dossier protégé.', busy: 'Le stockage est occupé, réessaie dans un instant.', cancelled: 'Annulé.', disabled: 'Le stockage ASUS n\'est pas configuré.' };
  return new StoreError(code, msgs[code] ?? msgs[`http_${st}`] ?? `Erreur de stockage (${code}).`, st || 502, e.extra ?? {}); };

// ═════════════════════════════════ ASUS ═════════════════════════════════════
export class AsusStore {
  constructor() { this.kind = 'asus'; }
  async ready({ quick = false } = {}) {
    let s; for (let i = 0; i < (quick ? 1 : 3); i++) { s = await A.asusStatus({ force: true }); if (s.up || ['disabled', 'unauthorized'].includes(s.reason) || s.httpStatus === 401 || s.httpStatus === 403) break; await new Promise(r => setTimeout(r, 800 * (i + 1))); }   // 3 essais : un agent momentanément occupé n'est pas « éteint »
    if (!s.up) return { up: false, reason: s.reason, detail: s.detail, httpStatus: s.httpStatus, usable: 0 };
    if ((s.proto ?? 1) < A.MIN_PROTO) return { up: false, reason: 'agent_outdated', detail: `agent ASUS v${s.version ?? '?'} (protocole ${s.proto ?? 1}) trop ancien : relance deploy/asus/install-asus.sh`, usable: 0 };
    return { up: true, free: s.free, total: s.total, usable: s.usable }; }
  async list(dir) { try { return (await A.asusList(dir)).map(i => ({ name: i.name, rel: i.rel, type: i.type, size: i.size, mtime: i.mtime })); } catch (e) { throw mapAsus(e); } }
  async stat(rel) { try { const h = await A.asusHead(rel); return h.exists ? { exists: true, size: h.size } : { exists: false }; } catch (e) { throw mapAsus(e); } }
  async read(rel, { start, end, signal } = {}) {
    try { const res = await A.asusRead(rel, { start, end, signal }); if (res.status === 416) return { status: 416, size: Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 0) };
      const cr = /bytes (\d+)-(\d+)\/(\d+)/.exec(res.headers.get('content-range') ?? ''); const len = Number(res.headers.get('content-length'));
      return cr ? { status: 206, start: +cr[1], end: +cr[2], size: +cr[3], body: Readable.fromWeb(res.body) } : { status: 200, start: 0, end: len - 1, size: len, body: Readable.fromWeb(res.body) }; } catch (e) { throw mapAsus(e); }
  }
  async pull(rel, dest, o = {}) { try { return await A.asusGet(rel, dest, o); } catch (e) { throw mapAsus(e); } }
  async push(local, rel, o = {}) { try { return await A.asusPut(local, rel, o); } catch (e) { throw mapAsus(e); } }
  async remove(rel, { recursive = false } = {}) { try { return await A.asusDelete(rel, { recursive }); } catch (e) { throw mapAsus(e); } }
  async op(op, args, o) { try { return await A.asusOp(op, args, o); } catch (e) { throw mapAsus(e); } }
}

// ═════════════════════════════════ Local ════════════════════════════════════
export class LocalStore {
  constructor(root) { this.kind = 'local'; this.root = root; for (const d of TOP) fs.mkdirSync(path.join(root, d), { recursive: true }); this.ops = createOps(root); }
  async ready() { const d = diskSpace(this.root); return { up: true, free: d.free, total: d.total, usable: Math.max(0, d.free - 5 * 1024 ** 3) }; }
  abs(rel, { mustExist = false } = {}) { const a = resolveInside(this.root, rel); if (!a) throw new StoreError('invalid_path', 'Chemin invalide.', 400); if (mustExist && !fs.existsSync(a)) throw new StoreError('not_found', 'Fichier introuvable.', 404); return a; }
  async list(dir) { const a = this.abs(dir); if (!fs.existsSync(a) || !fs.statSync(a).isDirectory()) throw new StoreError('not_found', 'Dossier introuvable.', 404);
    return fs.readdirSync(a).filter(n => !n.startsWith('.') && !n.endsWith('.czpart')).map(n => { try { const p = path.join(a, n); const st = fs.lstatSync(p); if (st.isSymbolicLink()) return null; return { name: n, rel: path.relative(this.root, p).split(path.sep).join('/'), type: st.isDirectory() ? 'dir' : 'file', size: st.isDirectory() ? 0 : st.size, mtime: Math.floor(st.mtimeMs) }; } catch { return null; } }).filter(Boolean); }
  async stat(rel) { const a = this.abs(rel); try { const st = fs.statSync(a); return st.isFile() ? { exists: true, size: st.size } : { exists: false }; } catch { return { exists: false }; } }
  async read(rel, { start, end } = {}) { const a = this.abs(rel, { mustExist: true }); const st = fs.statSync(a); if (!st.isFile()) throw new StoreError('not_found', 'Fichier introuvable.', 404);
    const s = start ?? 0, e = Math.min(end ?? st.size - 1, st.size - 1); if (s > e || s >= st.size) return { status: 416, size: st.size }; return { status: start != null || end != null ? 206 : 200, start: s, end: e, size: st.size, body: fs.createReadStream(a, { start: s, end: e }) }; }
  async pull(rel, dest, { signal, onProgress } = {}) { const a = this.abs(rel, { mustExist: true }); const tmp = `${dest}.part`; await pipeline(fs.createReadStream(a), fs.createWriteStream(tmp), ...(signal ? [{ signal }] : [])); fs.renameSync(tmp, dest); onProgress?.({ received: fs.statSync(dest).size, total: fs.statSync(dest).size }); return { ok: true, size: fs.statSync(dest).size }; }
  async push(local, rel, { overwrite = false, signal, onProgress } = {}) {
    const a = this.abs(rel); if (fs.existsSync(a) && !overwrite) throw new StoreError('exists', 'Ce nom existe déjà.', 409); fs.mkdirSync(path.dirname(a), { recursive: true });
    const tmp = `${a}.czpart`; try { await pipeline(fs.createReadStream(local), fs.createWriteStream(tmp), ...(signal ? [{ signal }] : [])); fs.renameSync(tmp, a); } catch (e) { fs.rmSync(tmp, { force: true }); throw e.name === 'AbortError' ? new StoreError('cancelled', 'Annulé.', 499) : e; }
    const size = fs.statSync(a).size; onProgress?.({ sent: size, total: size }); return { ok: true, size, rel };
  }
  async remove(rel, { recursive = false } = {}) { const a = this.abs(rel, { mustExist: true }); const st = fs.lstatSync(a); if (st.isDirectory() && !recursive) throw new StoreError('is_directory', 'C\'est un dossier.', 409); const freed = st.isDirectory() ? dirSize(a) : st.size; rmrf(a); return { ok: true, freed }; }
  async op(op, args, { signal } = {}) { try { return { ok: true, ...(await this.ops.exec(op, args, signal)) }; } catch (e) { if (e instanceof OpError) throw new StoreError(e.code, e.code, e.status, e.extra); throw e; } }
}

export function createStore({ dataDir, localRoot } = {}) {
  if (A.asusEnabled()) return new AsusStore();
  return new LocalStore(localRoot ?? process.env.TOOLS_LOCAL_STORE ?? path.join(dataDir, 'store'));
}

// ═══════════════ Fonctions communes (identiques pour les deux stockages) ════════════════
export const sha256 = async (store, rel, signal) => (await store.op('sha256', { rel: cleanRel(rel) }, { signal })).sha256;
export async function readText(store, rel, max = 2 * MB) {
  const r = cleanRel(rel); const st = await store.stat(r); if (!st.exists) throw new StoreError('not_found', 'Fichier introuvable.', 404); if (st.size > max) throw new StoreError('too_large', 'Fichier trop gros pour l\'éditeur (2 Mo max).', 413);
  const rd = await store.read(r); const chunks = []; for await (const c of rd.body) chunks.push(c); return Buffer.concat(chunks).toString('utf8');
}
export async function writeText(store, rel, text, { overwrite = false, tmpDir } = {}) {
  const r = cleanRel(rel); const buf = Buffer.from(String(text), 'utf8'); if (buf.length > 2 * MB) throw new StoreError('too_large', 'Contenu trop gros (2 Mo max).', 413);
  fs.mkdirSync(tmpDir, { recursive: true }); const tmp = path.join(tmpDir, `t-${crypto.randomBytes(6).toString('hex')}`); fs.writeFileSync(tmp, buf);
  try { return await store.push(tmp, r, { overwrite }); } finally { fs.rmSync(tmp, { force: true }); }
}
export { safeName };
