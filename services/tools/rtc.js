// services/tools/rtc.js — Transfert direct entre appareils (WebRTC) : SEUL le service de « signalisation » passe par Oracle.
// Les fichiers circulent directement d'un appareil à l'autre (canal de données chiffré DTLS) : ils ne transitent NI par Oracle NI par l'ASUS.
// Ici : liste des appareils connectés + relais de petits messages (offre/réponse/candidats ICE). Authentification obligatoire (cookie de session).
import crypto from 'node:crypto';
import { json, readJson, SECURITY_HEADERS } from '../common/http.js';

const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) || 'Appareil';

export function createRtc({ iceServers = [], maxPeers = 12, maxSignal = 16 * 1024 } = {}) {
  const peers = new Map();   // id → { id, name, res, since, hits:[], grace }
  const view = () => [...peers.values()].filter(p => p.res).map(p => ({ id: p.id, name: p.name, since: p.since }));
  const send = (p, ev, data) => { try { p.res?.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); return true; } catch { return false; } };
  const broadcast = () => { const l = view(); for (const p of peers.values()) send(p, 'peers', { peers: l.filter(x => x.id !== p.id) }); };
  const drop = (p) => { clearTimeout(p.grace); peers.delete(p.id); broadcast(); };
  const rate = (p) => { const n = Date.now(); p.hits = p.hits.filter(t => n - t < 10_000); p.hits.push(n); return p.hits.length <= 80; };
  return {
    peerCount: () => peers.size,
    stop() { for (const p of peers.values()) { clearTimeout(p.grace); try { p.res?.end(); } catch { /* ok */ } } peers.clear(); },
    async api(req, res, u, p, method, ctx) {
      if (!p.startsWith('/api/rtc/')) return false;
      if (p === '/api/rtc/join' && method === 'POST') {
        let b; try { b = await readJson(req, 1024); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; }
        if (peers.size >= maxPeers) return ctx.fail(res, 429, 'Trop d\'appareils connectés.'), true;
        const id = crypto.randomBytes(8).toString('hex'); peers.set(id, { id, name: cleanName(b.name), res: null, since: Date.now(), hits: [], grace: setTimeout(() => { const q = peers.get(id); if (q && !q.res) drop(q); }, 30_000) });
        return json(res, 200, { ok: true, peer: id, iceServers }), true;
      }
      if (p === '/api/rtc/stream' && method === 'GET') {
        const me = peers.get(String(u.searchParams.get('peer') ?? '')); if (!me) return ctx.fail(res, 404, 'Appareil inconnu : rejoins d\'abord.'), true;
        try { me.res?.end(); } catch { /* ancien flux */ } clearTimeout(me.grace);
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', ...SECURITY_HEADERS }); res.write('retry: 3000\n\n'); me.res = res;
        const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { /* fermé */ } }, 20_000); const end = setTimeout(() => { try { res.end(); } catch { /* ok */ } }, 30 * 60_000);
        const done = () => { clearInterval(ka); clearTimeout(end); if (me.res === res) { me.res = null; me.grace = setTimeout(() => { if (!me.res) drop(me); }, 30_000); broadcast(); } };
        req.on('close', done); res.on('close', done); broadcast(); return true;
      }
      if (p === '/api/rtc/signal' && method === 'POST') {
        let b; try { b = await readJson(req, maxSignal + 512); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; }
        const me = peers.get(String(b.peer ?? '')); if (!me) return ctx.fail(res, 404, 'Appareil inconnu.'), true; if (!rate(me)) return ctx.fail(res, 429, 'Trop de messages.'), true;
        const to = peers.get(String(b.to ?? '')); if (!to || !to.res || to.id === me.id) return ctx.fail(res, 404, 'Destinataire absent.'), true;
        if (!['offer', 'answer', 'ice', 'bye'].includes(b.type)) return ctx.fail(res, 400, 'Type de message invalide.'), true;
        const data = JSON.stringify(b.data ?? null); if (data.length > maxSignal) return ctx.fail(res, 413, 'Message trop gros.'), true;
        send(to, 'signal', { from: me.id, name: me.name, type: b.type, data: b.data ?? null, tid: String(b.tid ?? '').slice(0, 32) }); return json(res, 200, { ok: true }), true;
      }
      if (p === '/api/rtc/leave' && method === 'POST') { let b; try { b = await readJson(req, 512); } catch { return ctx.fail(res, 400, 'Requête invalide.'), true; } const me = peers.get(String(b.peer ?? '')); if (me) { try { me.res?.end(); } catch { /* ok */ } drop(me); } return json(res, 200, { ok: true }), true; }
      return false;
    },
  };
}
export const iceFromEnv = (env) => {
  const out = []; const stun = String(env('TOOLS_STUN_URLS', '')).split(',').map(s => s.trim()).filter(Boolean).filter(s => /^stuns?:[\w.\-]+(:\d+)?$/.test(s)); if (stun.length) out.push({ urls: stun });
  const turn = String(env('TOOLS_TURN_URLS', '')).split(',').map(s => s.trim()).filter(Boolean).filter(s => /^turns?:[\w.\-]+(:\d+)?(\?transport=(udp|tcp))?$/.test(s)); if (turn.length && env('TOOLS_TURN_USER', '') && env('TOOLS_TURN_CREDENTIAL', '')) out.push({ urls: turn, username: env('TOOLS_TURN_USER'), credential: env('TOOLS_TURN_CREDENTIAL') });
  return out;
};
