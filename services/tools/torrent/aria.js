// services/tools/torrent/aria.js — pilote aria2c (léger, en C++) : résolution des métadonnées et téléchargement d'UN torrent, avec progression, sans semer.
// RPC aria2 : 127.0.0.1 seulement, port aléatoire, secret aléatoire. Aucun port n'est ouvert vers l'extérieur par ce code (les pairs se connectent
// depuis Oracle ; sans règle de pare-feu entrante, seules les connexions SORTANTES aboutissent — voir docs).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { run } from '../exec.js';
import { parseTorrent } from './bencode.js';

const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const sleep = (ms, signal) => new Promise((r) => { const t = setTimeout(r, ms); signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
export class TorrentError extends Error { constructor(msg, code = 'torrent') { super(msg); this.user = true; this.code = code; } }

function baseArgs({ dir, rpcPort, secret, env }) {
  const lo = env.TOOLS_TORRENT_PORT_MIN ?? '51413', hi = env.TOOLS_TORRENT_PORT_MAX ?? '51423';
  return ['--no-conf=true', `--dir=${dir}`, '--enable-rpc=true', `--rpc-listen-port=${rpcPort}`, `--rpc-secret=${secret}`, '--rpc-listen-all=false', '--rpc-allow-origin-all=false',
    `--enable-dht=${env.TOOLS_TORRENT_DHT === '0' ? 'false' : 'true'}`, '--enable-dht6=false', '--bt-enable-lpd=false', '--enable-peer-exchange=true', `--listen-port=${lo}-${hi}`, `--dht-listen-port=${lo}-${hi}`, '--dht-file-path=/dev/null', '--dht-file-path6=/dev/null',
    '--seed-time=0', '--seed-ratio=0.0', `--max-overall-upload-limit=${env.TOOLS_TORRENT_UP ?? '32K'}`, ...(env.TOOLS_TORRENT_DOWN ? [`--max-overall-download-limit=${env.TOOLS_TORRENT_DOWN}`] : []), '--bt-max-peers=60', '--max-concurrent-downloads=1',
    '--file-allocation=none', '--disk-cache=8M', '--auto-file-renaming=false', '--allow-overwrite=false', '--check-integrity=false', '--summary-interval=0', '--console-log-level=error', '--human-readable=false', '--bt-tracker-connect-timeout=20', '--bt-tracker-timeout=30',
    '--user-agent=aria2', '--peer-agent=aria2/1.37.0', '--peer-id-prefix=-A2-', '--disable-ipv6=true', '--stop-with-process=' + process.pid, '--quiet=true'];
}
async function rpc(port, secret, method, params = []) {
  const r = await fetch(`http://127.0.0.1:${port}/jsonrpc`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: '1', method, params: [`token:${secret}`, ...params] }), signal: AbortSignal.timeout(8000) });
  const j = await r.json(); if (j.error) throw new Error(j.error.message); return j.result;
}
async function waitRpc(port, secret, signal, proc) { for (let i = 0; i < 60; i++) { if (signal?.aborted || proc.done) return false; try { await rpc(port, secret, 'aria2.getVersion'); return true; } catch { await sleep(200, signal); } } return false; }
function spawnAria(args, { signal, env, cwd }) {
  const ac = new AbortController(); const link = () => ac.abort(); signal?.addEventListener('abort', link, { once: true });
  const proc = { done: false, stderr: '' }; proc.p = run('aria2c', args, { signal: ac.signal, cwd, env, timeoutMs: 6 * 3600e3, nice: true, onStderrLine: (l) => { proc.stderr = (proc.stderr + l + '\n').slice(-2000); } }).then(r => { proc.done = true; return r; });
  proc.stop = async () => { ac.abort(); signal?.removeEventListener('abort', link); await proc.p.catch(() => {}); }; return proc;
}

/** Récupère le .torrent d'un magnet / infohash (DHT + trackers) — aucun fichier de données n'est téléchargé. */
export async function fetchMetadata({ magnet, dir, signal, env = process.env, timeoutMs = 120_000, onTick }) {
  fs.mkdirSync(dir, { recursive: true }); const rpcPort = await freePort(); const secret = crypto.randomBytes(16).toString('hex');
  const proc = spawnAria([...baseArgs({ dir, rpcPort, secret, env }), '--bt-metadata-only=true', '--bt-save-metadata=true', '--follow-torrent=false', '--bt-stop-timeout=0', magnet], { signal, env, cwd: dir });
  try {
    if (!(await waitRpc(rpcPort, secret, signal, proc))) throw new TorrentError('Le moteur torrent n\'a pas démarré.', 'engine'); const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (signal?.aborted) throw new TorrentError('Annulé.', 'cancelled'); const f = fs.readdirSync(dir).find(n => n.endsWith('.torrent'));
      if (f) { await sleep(200); return parseTorrent(fs.readFileSync(path.join(dir, f))); }
      try { const a = await rpc(rpcPort, secret, 'aria2.tellActive', [['connections', 'numSeeders']]); onTick?.({ connections: Number(a[0]?.connections ?? 0), seeders: Number(a[0]?.numSeeders ?? 0), elapsed: Date.now() - t0 }); } catch { /* ok */ }
      if (proc.done) throw new TorrentError('Le moteur torrent s\'est arrêté.', 'engine'); await sleep(1000, signal);
    }
    throw new TorrentError('Métadonnées introuvables : aucun pair n\'a répondu (torrent mort, ou infohash sans tracker et DHT inaccessible).', 'no_metadata');
  } finally { await proc.stop(); }
}

/** Télécharge les fichiers choisis (indices 1-based) dans dir. onProgress({percent, speed, seeders, connections, eta, downloaded, total, state}) */
export async function download({ source, dir, select, totalBytes, signal, env = process.env, onProgress, stallMs = 10 * 60_000, noSourceMs = 3 * 60_000, maxBytes }) {
  fs.mkdirSync(dir, { recursive: true }); const rpcPort = await freePort(); const secret = crypto.randomBytes(16).toString('hex');
  const args = [...baseArgs({ dir, rpcPort, secret, env }), '--follow-torrent=true', ...(select?.length ? [`--select-file=${select.join(',')}`] : []), '--bt-stop-timeout=0', source];
  const proc = spawnAria(args, { signal, env, cwd: dir }); const t0 = Date.now(); let lastProgress = Date.now(), lastBytes = 0, gotPeers = false, state = 'connecting';
  try {
    if (!(await waitRpc(rpcPort, secret, signal, proc))) throw new TorrentError('Le moteur torrent n\'a pas démarré.', 'engine');
    for (;;) {
      if (signal?.aborted) throw new TorrentError('Annulé.', 'cancelled'); if (proc.done) throw new TorrentError(`Le moteur torrent s'est arrêté${proc.stderr ? ` : ${proc.stderr.trim().split('\n').pop().slice(0, 150)}` : ''}.`, 'engine');
      const keys = ['gid', 'status', 'totalLength', 'completedLength', 'downloadSpeed', 'numSeeders', 'connections', 'errorMessage', 'errorCode', 'followedBy', 'bittorrent'];
      let act = []; let stopped = []; try { act = await rpc(rpcPort, secret, 'aria2.tellActive', [keys]); const w = await rpc(rpcPort, secret, 'aria2.tellWaiting', [0, 5, keys]); act = [...act, ...w]; stopped = await rpc(rpcPort, secret, 'aria2.tellStopped', [0, 5, keys]); } catch { await sleep(1000, signal); continue; }
      const err = stopped.find(s => s.status === 'error'); if (err) throw new TorrentError(`Échec du téléchargement (${err.errorMessage || `code ${err.errorCode}`}).`, 'engine');
      const cur = act.find(s => Number(s.totalLength) > 0) ?? act[0]; const done = stopped.find(s => s.status === 'complete' && !(s.followedBy?.length));
      if (done && !act.length) { onProgress?.({ percent: 100, speed: 0, seeders: 0, connections: 0, eta: 0, downloaded: Number(done.completedLength), total: Number(done.totalLength), state: 'done' }); return { bytes: Number(done.completedLength) }; }
      if (cur) {
        const total = Number(cur.totalLength) || totalBytes || 0; const dl = Number(cur.completedLength) || 0; const speed = Number(cur.downloadSpeed) || 0; const conn = Number(cur.connections) || 0; const seeders = Number(cur.numSeeders) || 0; if (conn > 0) gotPeers = true;
        if (maxBytes && total > maxBytes) throw new TorrentError(`Torrent trop gros (${(total / 1e9).toFixed(1)} Go, maximum ${(maxBytes / 1e9).toFixed(1)} Go).`, 'too_big');
        if (dl > lastBytes) { lastBytes = dl; lastProgress = Date.now(); }
        state = dl === 0 ? (conn ? 'starting' : 'connecting') : speed > 0 ? 'downloading' : 'stalled';
        onProgress?.({ percent: total ? Math.min(99, Math.floor(dl / total * 100)) : null, speed, seeders, connections: conn, eta: speed > 0 && total ? Math.round((total - dl) / speed) : null, downloaded: dl, total, state });
        if (dl === 0 && !gotPeers && Date.now() - t0 > noSourceMs) throw new TorrentError('Aucune source : personne ne partage ce torrent pour le moment (0 pair après ' + Math.round(noSourceMs / 60000) + ' min). Réessaie plus tard.', 'no_seeds');
        if (Date.now() - lastProgress > stallMs) throw new TorrentError(`Téléchargement bloqué (aucune donnée reçue depuis ${Math.round(stallMs / 60000)} min).`, 'stalled');
      } else onProgress?.({ percent: null, speed: 0, seeders: 0, connections: 0, eta: null, downloaded: 0, total: totalBytes ?? 0, state: 'connecting' });
      await sleep(1000, signal);
    }
  } finally { await proc.stop(); }
}
export const _internals = { baseArgs };
