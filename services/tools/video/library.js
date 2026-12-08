// services/tools/video/library.js — bibliothèque de vidéos hébergées. La vérité est sur l'ASUS (saved/videos/<id>/meta.json) ; Oracle garde un cache en mémoire.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cleanRel, StoreError, readText } from '../store.js';
import { run } from '../exec.js';
import { safeName } from '../../common/safe.js';

export const library = { current: null };
const ID_RE = /^[A-Za-z0-9_-]{16}$/;
export const isVideoId = (s) => ID_RE.test(String(s));
const PLAYER_KEYS = { color: (v) => { const c = String(v).replace(/^#/, ''); return /^[0-9a-fA-F]{3,8}$/.test(c) ? c.toLowerCase() : 'f5b301'; }, autoplay: Boolean, loop: Boolean, muted: Boolean, controls: Boolean };

export class Library {
  constructor({ store, dataDir }) { this.store = store; this.dir = dataDir; this.map = new Map(); this.loadedAt = 0; this.loading = null; this.views = {}; this.viewsFile = path.join(dataDir, 'video-views.json'); try { this.views = JSON.parse(fs.readFileSync(this.viewsFile, 'utf8')); } catch { /* aucun */ } this.vt = null; }
  async load(force = false) {
    if (!force && Date.now() - this.loadedAt < 300_000) return; if (this.loading) return this.loading;
    this.loading = (async () => {
      try { const dirs = await this.store.list('saved/videos').catch(() => []); const m = new Map();
        for (const d of dirs) { if (d.type !== 'dir' || !isVideoId(d.name)) continue; try { const e = JSON.parse(await readText(this.store, `saved/videos/${d.name}/meta.json`)); if (e?.id === d.name) m.set(e.id, e); } catch { /* meta absente ou illisible : ignorée */ } }
        this.map = m; this.loadedAt = Date.now(); } catch { /* ASUS injoignable : on garde le cache */ } finally { this.loading = null; }
    })(); return this.loading;
  }
  async list() { await this.load(); return [...this.map.values()].sort((a, b) => b.created - a.created); }
  async get(id) { if (!isVideoId(id)) return null; const e = this.map.get(id); if (e) return e; await this.load(true); return this.map.get(id) ?? null; }
  dirOf(id) { return `saved/videos/${id}`; }
  async persist(e) { const tmp = path.join(this.dir, 'tmp'); fs.mkdirSync(tmp, { recursive: true }); const f = path.join(tmp, `m-${crypto.randomBytes(5).toString('hex')}`); fs.writeFileSync(f, JSON.stringify(e, null, 1)); try { await this.store.push(f, `${this.dirOf(e.id)}/meta.json`, { overwrite: true }); } finally { fs.rmSync(f, { force: true }); } }
  async add(entry) { this.map.set(entry.id, entry); }
  async update(id, patch) {
    const e = await this.get(id); if (!e) throw new StoreError('not_found', 'Vidéo introuvable.', 404); const n = { ...e };
    if (patch.title !== undefined) n.title = String(patch.title).trim().slice(0, 120) || e.title; if (patch.description !== undefined) n.description = String(patch.description).slice(0, 500);
    if (patch.visibility !== undefined) { if (!['public', 'private'].includes(patch.visibility)) throw new StoreError('invalid', 'Accès invalide.', 400); n.visibility = patch.visibility; }
    if (patch.player) { n.player = { ...e.player }; for (const [k, f] of Object.entries(PLAYER_KEYS)) if (patch.player[k] !== undefined) n.player[k] = f(patch.player[k]); }
    await this.persist(n); this.map.set(id, n); return n;
  }
  async remove(id) { const e = await this.get(id); if (!e) throw new StoreError('not_found', 'Vidéo introuvable.', 404); await this.store.op('removeTree', { rel: this.dirOf(id) }); this.map.delete(id); delete this.views[id]; return true; }
  async addSubtitle(id, { name, lang, label, text }) {
    const e = await this.get(id); if (!e) throw new StoreError('not_found', 'Vidéo introuvable.', 404); if (e.subs.length >= 20) throw new StoreError('too_many', 'Trop de sous-titres (20 max).', 400);
    const dir = path.join(this.dir, 'tmp'); fs.mkdirSync(dir, { recursive: true }); const tag = crypto.randomBytes(5).toString('hex'); const ext = (path.extname(name).slice(1).toLowerCase() || 'srt').replace(/[^a-z]/g, '').slice(0, 4) || 'srt'; if (!['srt', 'vtt', 'ass', 'ssa'].includes(ext)) throw new StoreError('invalid', 'Format de sous-titres : .srt, .vtt, .ass ou .ssa.', 400);
    const src = path.join(dir, `s-${tag}.${ext}`), out = path.join(dir, `s-${tag}.vtt`);
    try {
      fs.writeFileSync(src, text); const r = await run('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-sub_charenc', 'UTF-8', '-i', src, out], { timeoutMs: 60_000 }); if (r.code !== 0 || !fs.existsSync(out)) throw new StoreError('invalid', 'Sous-titres illisibles (encodage UTF-8 attendu).', 400);
      const l = (String(lang ?? 'und').toLowerCase().replace(/[^a-z-]/g, '').slice(0, 8)) || 'und'; const file = `sub-ext${Date.now().toString(36)}-${safeName(l, 'und', 8)}.vtt`; await this.store.push(out, cleanRel(`${this.dirOf(id)}/${file}`), { overwrite: false });
      const n = { ...e, subs: [...e.subs, { file, lang: l, label: String(label ?? '').slice(0, 40) || l.toUpperCase(), default: false }] }; await this.persist(n); this.map.set(id, n); return n;
    } finally { fs.rmSync(src, { force: true }); fs.rmSync(out, { force: true }); }
  }
  async removeSubtitle(id, file) { const e = await this.get(id); const s = e?.subs.find(x => x.file === file); if (!s) throw new StoreError('not_found', 'Sous-titre introuvable.', 404); await this.store.remove(`${this.dirOf(id)}/${s.file}`).catch(() => {}); const n = { ...e, subs: e.subs.filter(x => x.file !== file) }; await this.persist(n); this.map.set(id, n); return n; }
  view(id) { this.views[id] = (this.views[id] ?? 0) + 1; clearTimeout(this.vt); this.vt = setTimeout(() => { try { fs.writeFileSync(this.viewsFile, JSON.stringify(this.views)); } catch { /* ok */ } }, 5000); this.vt.unref?.(); }
  stop() { clearTimeout(this.vt); try { fs.writeFileSync(this.viewsFile, JSON.stringify(this.views)); } catch { /* ok */ } }
}
