// services/tools/torrent/index.js — « Lecteur torrent » : torrent (fichier / lien .torrent / magnet / infohash) → téléchargement sur ORACLE (aria2c, sans semer)
// → même chaîne que « Lecteur vidéo » (remux sans perte ou réencodage H.264) → stockage sur l'ASUS → page de lecture + iframe.
// Choix d'architecture : voir deploy/VIDEO-TORRENT.md. Désactivé par défaut : TOOLS_TORRENT=1 est requis (les pairs voient l'IP publique d'Oracle).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { json, readJson } from '../../common/http.js';
import { assertPublicUrl } from '../../common/net.js';
import { fail, sel, num, txt, ToolError } from '../registry.js';
import { have } from '../exec.js';
import { ingestFile, afterIngest } from '../video/ingest.js';
import { parseTorrent, parseMagnet, BencodeError } from './bencode.js';
import { fetchMetadata, download, TorrentError } from './aria.js';

export const torrentEnabled = () => process.env.TOOLS_TORRENT === '1';
let lock = Promise.resolve();                                        // un seul torrent à la fois, quelle que soit la capacité du moteur de tâches
const exclusive = async (fn) => { const prev = lock; let rel; lock = new Promise(r => { rel = r; }); await prev.catch(() => {}); try { return await fn(); } finally { rel(); } };
const hum = (n) => { n = Number(n) || 0; const u = ['o', 'Ko', 'Mo', 'Go', 'To']; let i = 0; while (n >= 1024 && i < 4) { n /= 1024; i++; } return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`; };
const mins = (s) => (s == null ? '' : s < 90 ? `~${s} s` : s < 5400 ? `~${Math.round(s / 60)} min` : `~${(s / 3600).toFixed(1)} h`);

/** Télécharge un .torrent depuis une URL publique (redirections vérifiées une à une, 5 Mo max). */
export async function fetchTorrentUrl(url, { lookup, fetchImpl = fetch } = {}) {
  let cur = await assertPublicUrl(url, { lookup }).catch(e => { throw new TorrentError(e.message === 'private_url' ? 'Adresse interne refusée.' : 'Lien invalide.', 'url'); });
  for (let hop = 0; hop < 4; hop++) {
    const r = await fetchImpl(cur, { redirect: 'manual', signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CheezivoTools)', Accept: 'application/x-bittorrent,*/*' } });
    if ([301, 302, 303, 307, 308].includes(r.status)) { const loc = r.headers.get('location'); if (!loc) throw new TorrentError('Redirection invalide.', 'url'); cur = await assertPublicUrl(new URL(loc, cur).toString(), { lookup }).catch(() => { throw new TorrentError('Redirection vers une adresse refusée.', 'url'); }); continue; }
    if (!r.ok) throw new TorrentError(`Le site a répondu ${r.status} (le lien .torrent est-il correct ?).`, 'url');
    const len = Number(r.headers.get('content-length') ?? 0); if (len > 5 * 1024 * 1024) throw new TorrentError('Fichier .torrent trop gros.', 'url');
    const chunks = []; let n = 0; for await (const c of r.body) { n += c.length; if (n > 5 * 1024 * 1024) throw new TorrentError('Fichier .torrent trop gros.', 'url'); chunks.push(c); } return Buffer.concat(chunks);
  }
  throw new TorrentError('Trop de redirections.', 'url');
}
/** source texte → { kind:'file'|'magnet', buf?, magnet?, parsed? } */
export async function resolveSource(text, { lookup, fetchImpl } = {}) {
  const x = String(text ?? '').trim(); if (!x) throw new TorrentError('Indique un fichier .torrent, un lien .torrent, un magnet ou un infohash.', 'source');
  const mg = parseMagnet(x); if (mg) return { kind: 'magnet', magnet: mg.magnet, infohash: mg.infohash, trackers: mg.trackers, name: mg.name };
  if (/^https?:\/\//i.test(x)) { const buf = await fetchTorrentUrl(x, { lookup, fetchImpl }); try { const parsed = parseTorrent(buf); return { kind: 'file', buf, parsed, infohash: parsed.infohash }; } catch (e) { if (e instanceof BencodeError) throw new TorrentError(`Ce lien ne renvoie pas un fichier .torrent valide (${e.message}).`, 'source'); throw e; } }
  throw new TorrentError('Source non reconnue : fournis un lien http(s) vers un .torrent, un magnet:?xt=urn:btih:…, ou un infohash (40 caractères hexadécimaux).', 'source');
}
export const pickFile = (parsed, index) => { if (index > 0) { const f = parsed.files.find(x => x.index === index); if (!f) throw new TorrentError(`Le fichier n° ${index} n'existe pas dans ce torrent.`, 'select'); return f; } const vids = parsed.files.filter(f => f.video); if (!vids.length) throw new TorrentError('Aucun fichier vidéo dans ce torrent.', 'select'); return vids.sort((a, b) => b.size - a.size)[0]; };

export const torrentTools = [
  { id: 'torrent-video', cat: 'media', icon: '🧲', name: 'Lecteur torrent', desc: 'Télécharge un torrent (réservé aux contenus que tu as le droit de télécharger), le prépare pour le web et le range sur l\'ASUS avec une page de lecture.', accepts: ['torrent'], min: 0, max: 1, needs: ['aria2c', 'ffmpeg', 'ffprobe'], gate: torrentEnabled, gateName: 'TOOLS_TORRENT=1', heavy: true, expand: 0.2,
    options: [txt('source', 'Lien .torrent, magnet ou infohash (ou envoie un fichier .torrent)', { maxLength: 2000, default: '' }), num('fileIndex', 'Fichier du torrent (0 = la plus grosse vidéo)', 0, 20000, 0), { key: 'ack', label: 'Je confirme avoir le droit de télécharger et d\'héberger ce contenu', type: 'bool', default: false },
      txt('title', 'Titre', { maxLength: 120, default: '' }), sel('maxHeight', 'Hauteur max', [{ value: '0', label: 'Inchangée' }, { value: '1080', label: '1080p' }, { value: '720', label: '720p' }, { value: '480', label: '480p' }], '0'), num('audioTrack', 'Piste audio (0 = première)', 0, 20, 0), num('burnSub', 'Incruster les sous-titres de la piste n° (−1 = non)', -1, 20, -1),
      { key: 'extractSubs', label: 'Extraire les sous-titres texte en WebVTT', type: 'bool', default: true }, sel('preset', 'Vitesse de réencodage', [{ value: 'ultrafast', label: 'Très rapide' },
      { value: 'veryfast', label: 'Rapide' }, { value: 'faster', label: 'Équilibrée' }, { value: 'medium', label: 'Qualité' }], 'ultrafast'), num('crf', 'Qualité du réencodage (18 = haute)', 16, 30, 23),
      sel('visibility', 'Accès', [{ value: 'private', label: 'Privé (connexion requise)' }, { value: 'public', label: 'Public (toute personne ayant le lien)' }], 'private')],
    async run(ctx) {
      if (!torrentEnabled()) fail('Le lecteur torrent est désactivé sur ce serveur (TOOLS_TORRENT=1 requis).'); const o = ctx.opts; if (!o.ack) fail('Coche la confirmation : le contenu doit être autorisé.');
      const env = process.env; const maxBytes = parseFloat(env.TOOLS_TORRENT_MAX_GB ?? '10') * 1024 ** 3; const mod = ctx.moduleOptions ?? {};
      return exclusive(async () => {
        let src; if (ctx.inputs[0]) { const buf = fs.readFileSync(ctx.inputs[0].path); try { const parsed = parseTorrent(buf); src = { kind: 'file', buf, parsed, infohash: parsed.infohash }; } catch (e) { fail(`Fichier .torrent invalide (${e.message}).`); } } else src = await resolveSource(o.source, mod);
        let parsed = src.parsed; const dir = path.join(ctx.workDir, 'bt'); fs.mkdirSync(dir, { recursive: true });
        if (!parsed) { ctx.report('Recherche des métadonnées (DHT / trackers)…'); try { parsed = await fetchMetadata({ magnet: src.magnet, dir: path.join(ctx.workDir, 'meta'), signal: ctx.signal, env, timeoutMs: 150_000, onTick: (t) => ctx.report(`Recherche des métadonnées… ${t.connections} connexion(s)`) }); } catch (e) { if (e instanceof TorrentError) fail(e.message); throw e; } if (parsed.infohash !== src.infohash) fail('Les métadonnées reçues ne correspondent pas à l\'infohash demandé : abandon.'); }
        const file = pickFile(parsed, o.fileIndex); if (file.size > maxBytes) fail(`Fichier trop gros (${hum(file.size)}, maximum ${hum(maxBytes)}).`);
        if (file.size * 1.6 > ctx.diskFree()) fail(`Pas assez de place temporaire sur Oracle (besoin d'environ ${hum(file.size * 1.6)}, disponible ${hum(ctx.diskFree())}).`);
        const tf = path.join(ctx.workDir, 'src.torrent'); fs.writeFileSync(tf, src.buf ?? await (async () => { const b = path.join(ctx.workDir, 'meta'); return fs.readFileSync(path.join(b, fs.readdirSync(b).find(n => n.endsWith('.torrent')))); })());
        ctx.report(`Torrent « ${parsed.name} » — ${hum(file.size)} : connexion aux sources…`);
        try { await download({ source: tf, dir, select: [file.index], totalBytes: file.size, signal: ctx.signal, env, maxBytes, noSourceMs: parseFloat(env.TOOLS_TORRENT_NOSOURCE_MIN ?? '3') * 60_000, stallMs: parseFloat(env.TOOLS_TORRENT_STALL_MIN ?? '10') * 60_000,
          onProgress: (p) => ctx.report(p.state === 'connecting' ? 'Connexion aux sources…' : `${p.state === 'stalled' ? 'En attente de sources' : 'Téléchargement'} ${p.percent ?? '?'} % · ${p.seeders} source(s) · ${p.connections} connexion(s) · ${hum(p.speed)}/s${p.eta != null ? ` · ${mins(p.eta)}` : ''}`, p.percent == null ? undefined : p.percent * 0.5) }); }
        catch (e) { if (e instanceof TorrentError) { if (e.code === 'cancelled') throw new ToolError('Annulé.'); fail(e.message); } throw e; }
        const abs = path.join(dir, file.path); let real; try { real = fs.realpathSync(abs); } catch { fail('Fichier téléchargé introuvable.'); } if (!real.startsWith(fs.realpathSync(dir) + path.sep)) fail('Chemin dangereux dans le torrent.');
        const name = path.basename(file.path); const f = { id: crypto.randomBytes(4).toString('hex'), name, base: path.basename(name, path.extname(name)), ext: path.extname(name).slice(1).toLowerCase(), path: real, size: fs.statSync(real).size, fromStore: false, storeRel: null, kind: 'video' };
        ctx.report('Téléchargement terminé : analyse de la vidéo…'); await ingestFile(ctx, f, { ...o, original: 'copy', title: o.title || parsed.name }); ctx.meta.entry.source = { ...ctx.meta.entry.source, name: `torrent:${parsed.infohash}`, torrent: { infohash: parsed.infohash, file: file.path.slice(0, 200) } };
        fs.writeFileSync(path.join(ctx.outDir, 'meta.json'), JSON.stringify(ctx.meta.entry, null, 1));
      });
    },
    after: (a) => afterIngest(a) },
];

export function createTorrentModule({ store, jm, cfg, fail: failJson, errOf, moduleOptions = {} }) {
  void store; let inspecting = false;
  return {
    async api(req, res, u, p, method) {
      if (p === '/api/torrents/status' && method === 'GET') return json(res, 200, { ok: true, enabled: torrentEnabled(), aria2: have('aria2c'), maxGb: parseFloat(process.env.TOOLS_TORRENT_MAX_GB ?? '10'), dht: process.env.TOOLS_TORRENT_DHT !== '0' }), true;
      if (p !== '/api/torrents/inspect' || method !== 'POST') return false;
      if (!torrentEnabled()) return failJson(res, 403, 'Le lecteur torrent est désactivé (TOOLS_TORRENT=1 requis côté serveur).'), true;
      if (inspecting) return failJson(res, 429, 'Une analyse est déjà en cours.'), true;
      let b; try { b = await readJson(req, 8192); } catch { return failJson(res, 400, 'Requête invalide.'), true; }
      inspecting = true; const tmp = path.join(cfg.dataDir, 'work', 'tmp', `bt-${crypto.randomBytes(5).toString('hex')}`);
      try {
        let parsed, src;
        if (b.upload) { const up = jm.uploads.get(String(b.upload)); if (!up?.done || up.size > 5 * 1024 * 1024) return failJson(res, 400, 'Fichier .torrent invalide.'), true; try { parsed = parseTorrent(fs.readFileSync(up.path)); } catch (e) { return failJson(res, 400, `Fichier .torrent invalide (${e.message}).`), true; } }
        else { src = await resolveSource(b.source, moduleOptions); parsed = src.parsed; if (!parsed) parsed = await fetchMetadata({ magnet: src.magnet, dir: tmp, env: process.env, timeoutMs: 90_000 }); if (parsed.infohash !== src.infohash) return failJson(res, 502, 'Métadonnées incohérentes avec l\'infohash.'), true; }
        const max = parseFloat(process.env.TOOLS_TORRENT_MAX_GB ?? '10') * 1024 ** 3; const vids = parsed.files.filter(f => f.video);
        return json(res, 200, { ok: true, infohash: parsed.infohash, name: parsed.name, total: parsed.total, trackers: parsed.trackers.length, noTracker: parsed.trackers.length === 0, files: parsed.files.slice(0, 500), moreFiles: Math.max(0, parsed.files.length - 500), best: vids.length ? [...vids].sort((a, b2) => b2.size - a.size)[0].index : null, tooBig: parsed.total > max && !vids.some(v => v.size <= max), maxBytes: max }), true;
      } catch (e) { if (e instanceof TorrentError) return failJson(res, e.code === 'no_metadata' ? 504 : 400, e.message), true; errOf(res, e); return true; }
      finally { inspecting = false; fs.rmSync(tmp, { recursive: true, force: true }); }
    },
    busy: () => inspecting, stop() { /* rien */ },
  };
}
