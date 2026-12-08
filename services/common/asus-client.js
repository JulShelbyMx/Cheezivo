// services/common/asus-client.js — client du stockage secondaire ASUS (via Tailscale), partagé par le bot (src/handlers/remoteStorage.js la ré-exporte) et par Cheezivo Tools.
// Oracle reste prioritaire : ce module ne sert que de débordement / de moteur pour les gros traitements.
// Aucune donnée existante n'est déplacée ni supprimée sans demande explicite (asusDelete n'est appelé que par une action de l'utilisateur).
import fs from 'node:fs';
import crypto from 'node:crypto';

const CHUNK = 32 * 1024 * 1024;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export const asusConfig = () => ({ url: (process.env.ASUS_URL ?? '').replace(/\/+$/, ''), token: process.env.ASUS_TOKEN ?? '', webUrl: (process.env.ASUS_TOOLS_PUBLIC || process.env.ASUS_TOOLS_URL || '').replace(/\/+$/, '') });
export const MIN_PROTO = 2;   // protocole minimal requis par Cheezivo Tools (agent ≥ 1.2.0)
export const asusEnabled = () => { const c = asusConfig(); return /^https?:\/\//.test(c.url) && c.token.length >= 24; };

export class AsusError extends Error { constructor(code, message, status = 0) { super(message ?? code); this.code = code; this.status = status; } }

// ── Coupe-circuit : après 3 échecs réseau d'affilée, ASUS est considéré « éteint » 60 s (on ne bloque jamais le bot) ──
const state = { fails: 0, downUntil: 0, last: null, lastAt: 0 };
export const _resetAsusState = () => { state.fails = 0; state.downUntil = 0; state.last = null; state.lastAt = 0; };
const noteOk = () => { state.fails = 0; state.downUntil = 0; };
const noteFail = () => { if (++state.fails >= 3) state.downUntil = Date.now() + 60_000; };

async function req(method, p, { headers = {}, body, timeoutMs = 20_000, signal, raw = false, retries = 2 } = {}) {
  const c = asusConfig(); if (!asusEnabled()) throw new AsusError('disabled', 'ASUS_URL / ASUS_TOKEN non configurés');
  if (Date.now() < state.downUntil && !raw) throw new AsusError('down', 'ASUS injoignable (nouvelle tentative dans un instant)');
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs); const onAbort = () => ctl.abort(); signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(`${c.url}${p}`, { method, headers: { Authorization: `Bearer ${c.token}`, ...headers }, body, signal: ctl.signal });
      clearTimeout(t); signal?.removeEventListener('abort', onAbort);
      if (res.status >= 500 && res.status !== 507 && i < retries) { await res.arrayBuffer().catch(() => {}); await sleep(600 * 2 ** i); continue; }
      noteOk(); return res;
    } catch (e) {
      clearTimeout(t); signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) throw new AsusError('cancelled', 'annulé');
      lastErr = e; noteFail(); if (state.downUntil > Date.now()) break; await sleep(600 * 2 ** i);
    }
  }
  const timedOut = lastErr?.name === 'AbortError';
  throw new AsusError(timedOut ? 'timeout' : 'unreachable', timedOut ? `ASUS trop lent à répondre (> ${Math.round(timeoutMs / 1000)} s) : l'agent est sans doute occupé, ce n'est pas forcément une panne` : `ASUS injoignable : ${lastErr?.cause?.code ?? lastErr?.message ?? 'erreur réseau'}`);
}
const asJson = async (res) => { let j = {}; try { j = await res.json(); } catch { /* corps vide */ } if (!res.ok) throw new AsusError(j.error ?? `http_${res.status}`, j.error ?? `HTTP ${res.status}`, res.status); return j; };

/** État d'ASUS (mis en cache 20 s). Ne lève jamais : { up:false, reason } si indisponible. */
export async function asusStatus({ force = false } = {}) {
  if (!asusEnabled()) return { up: false, reason: 'disabled' };
  if (!force && Date.now() - state.lastAt < 20_000 && state.last) return state.last;
  try { const j = await asJson(await req('GET', '/v1/status', { timeoutMs: 8000, retries: 1, raw: force })); state.last = { up: true, ...j }; }
  catch (e) { state.last = { up: false, reason: e.code, detail: e.message, httpStatus: e.status || undefined }; }
  state.lastAt = Date.now(); return state.last;
}
/** Réponse immédiate (cache) : ASUS a-t-il répondu récemment ? */
export const asusUp = () => asusEnabled() && !!state.last?.up && Date.now() < state.lastAt + 90_000 && Date.now() >= state.downUntil;
/** Octets utilisables d'après le dernier état connu (0 si hors ligne) — synchrone, sans réseau. */
export const asusUsableCached = () => (asusUp() ? (state.last.usable ?? 0) : 0);

/** Surveille ASUS toutes les 60 s (journal à chaque changement d'état). Ne bloque jamais le démarrage. */
let monitor = null;
export function startAsusMonitor(onChange) {
  if (!asusEnabled() || monitor) return;
  let was = null;
  const tick = async () => { const s = await asusStatus({ force: true }); if (was !== s.up) { console.log(`[ASUS] ${s.up ? `en ligne — ${(s.usable / 1024 ** 3).toFixed(0)} Go utilisables` : `hors ligne (${s.reason})`}`); if (was !== null) { try { onChange?.(s); } catch { /* ignoré */ } } was = s.up; } };
  tick(); monitor = setInterval(tick, 60_000); monitor.unref();
}

/** Octets utilisables sur ASUS (au-dessus du plancher de sécurité), 0 si hors ligne. */
export async function asusUsableBytes() { const s = await asusStatus(); return s.up ? s.usable : 0; }

export async function asusList(dir = '') { return (await asJson(await req('GET', `/v1/list?dir=${encodeURIComponent(dir)}`))).items; }
export async function asusDelete(rel, { recursive = false } = {}) { return asJson(await req('DELETE', `/v1/files/${rel.split('/').map(encodeURIComponent).join('/')}${recursive ? '?recursive=1' : ''}`)); }
export async function asusHead(rel) {
  const res = await req('HEAD', `/v1/files/${rel.split('/').map(encodeURIComponent).join('/')}`, { retries: 1 });
  if (res.status === 200) return { exists: true, size: Number(res.headers.get('content-length')) };
  if (res.status === 404) return { exists: false, partSize: Number(res.headers.get('x-part-size') ?? 0) };
  throw new AsusError(`http_${res.status}`, `HTTP ${res.status}`, res.status);
}

const sha256File = (file) => new Promise((resolve, reject) => { const h = crypto.createHash('sha256'); fs.createReadStream(file).on('data', d => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject); });

/**
 * Envoie un fichier local vers ASUS par morceaux de 32 Mo, avec reprise après coupure et contrôle de taille + SHA-256.
 * Le fichier local n'est JAMAIS supprimé ici : à l'appelant de le faire une fois le retour { ok:true } reçu.
 */
export async function asusPut(localPath, rel, { onProgress, signal, overwrite = false } = {}) {
  const st = fs.statSync(localPath); const size = st.size; const sha = await sha256File(localPath);
  const url = `/v1/files/${rel.split('/').map(encodeURIComponent).join('/')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    let offset = 0;
    try { const h = await asusHead(rel); if (h.exists && !overwrite) throw new AsusError('exists', 'Le fichier existe déjà sur ASUS', 409); offset = h.exists ? 0 : Math.min(h.partSize ?? 0, size); } catch (e) { if (e.code === 'exists') throw e; throw e; }
    const fh = await fs.promises.open(localPath, 'r');
    try {
      do {
        const len = Math.min(CHUNK, size - offset); const buf = Buffer.allocUnsafe(len); if (len) await fh.read(buf, 0, len, offset);
        const final = offset + len >= size;
        const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': String(len), 'X-Upload-Offset': String(offset) };
        if (final) Object.assign(headers, { 'X-Upload-Final': '1', 'X-Upload-Size': String(size), 'X-Upload-Sha256': sha, ...(overwrite ? { 'X-Upload-Overwrite': '1' } : {}) });
        let res; for (let t = 0; t < 4; t++) { try { res = await req('PUT', url, { headers, body: buf, timeoutMs: 15 * 60_000, signal, retries: 0, raw: true }); break; } catch (e) { if (e.code === 'cancelled' || t === 3) throw e; await sleep(1500 * (t + 1)); } }
        if (res.status === 409) { const j = await res.json().catch(() => ({})); if (j.error === 'offset_mismatch') { offset = j.size ?? 0; continue; } throw new AsusError(j.error ?? 'conflict', j.error, 409); }
        if (res.status === 422) { const j = await res.json().catch(() => ({})); throw new AsusError('integrity', `Contrôle d'intégrité échoué (${j.error ?? '422'})`, 422); }
        const j = await asJson(res); offset += len; onProgress?.({ sent: Math.min(offset, size), total: size });
        if (final) return { ok: true, size: j.size, rel: j.rel ?? rel };
      } while (offset < size);
      return { ok: true, size, rel };
    } catch (e) {
      if (e.code === 'integrity' && attempt === 0) { await asusDelete(rel + '.czpart').catch(() => {}); continue; }     // morceau d'une ancienne version : on repart de zéro une fois
      throw e;
    } finally { await fh.close(); }
  }
  throw new AsusError('integrity', 'Le contrôle d\'intégrité échoue à nouveau : transfert abandonné');
}

/** Télécharge un fichier d'ASUS vers `dest` (reprise possible : si dest existe partiellement, on continue). */
export async function asusGet(rel, dest, { onProgress, signal } = {}) {
  const url = `/v1/files/${rel.split('/').map(encodeURIComponent).join('/')}`; const h = await asusHead(rel); if (!h.exists) throw new AsusError('not_found', 'Fichier introuvable sur ASUS', 404);
  const part = `${dest}.part`; let have = fs.existsSync(part) ? fs.statSync(part).size : 0; if (have > h.size) { fs.rmSync(part); have = 0; }
  if (have < h.size) {
    const res = await req('GET', url, { headers: have ? { Range: `bytes=${have}-` } : {}, timeoutMs: 60_000, signal, retries: 1 }); if (!(res.status === 200 || res.status === 206)) throw new AsusError(`http_${res.status}`, 'Téléchargement refusé', res.status);
    const out = fs.createWriteStream(part, { flags: have && res.status === 206 ? 'a' : 'w' }); let got = res.status === 206 ? have : 0;
    for await (const chunk of res.body) { if (signal?.aborted) { out.destroy(); throw new AsusError('cancelled', 'annulé'); } if (!out.write(chunk)) await new Promise(r => out.once('drain', r)); got += chunk.length; onProgress?.({ received: got, total: h.size }); }
    await new Promise((r, j) => out.end(e => (e ? j(e) : r())));
  }
  if (fs.statSync(part).size !== h.size) throw new AsusError('incomplete', 'Téléchargement incomplet (relance pour reprendre)');
  fs.renameSync(part, dest); return { ok: true, size: h.size };
}

// ── Lecture en flux (avec plage d'octets) et opérations légères exécutées SUR ASUS (sans déplacer le fichier) ──
/** Réponse brute (200/206) pour relayer un fichier d'ASUS vers un navigateur, sans l'écrire sur le disque d'Oracle. */
export async function asusRead(rel, { start, end, signal } = {}) {
  const headers = start != null || end != null ? { Range: `bytes=${start ?? 0}-${end ?? ''}` } : {};
  const res = await req('GET', `/v1/files/${rel.split('/').map(encodeURIComponent).join('/')}`, { headers, timeoutMs: 60_000, signal, retries: 1 });
  if (res.status === 404) throw new AsusError('not_found', 'Fichier introuvable sur ASUS', 404);
  if (!(res.status === 200 || res.status === 206 || res.status === 416)) throw new AsusError(`http_${res.status}`, 'Lecture refusée', res.status);
  return res;
}
/** Opération légère côté ASUS (renommer, SHA-256, doublons, découper, recoller…) : seul le résultat voyage. */
export async function asusOp(op, args = {}, { signal, timeoutMs = 45 * 60_000 } = {}) {
  return asJson(await req('POST', '/v1/ops', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, ...args }), timeoutMs, signal, retries: 0 }));
}

// ── Téléchargements exécutés SUR ASUS ────────────────────────────────────────
export async function asusStartJob(spec, { cookies = null } = {}) { return (await asJson(await req('POST', '/v1/jobs', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ spec, cookies }) }))).job; }
export async function asusJob(id) { return (await asJson(await req('GET', `/v1/jobs/${encodeURIComponent(id)}`))).job; }
export async function asusCancelJob(id) { return (await asJson(await req('DELETE', `/v1/jobs/${encodeURIComponent(id)}`))).job; }

/** Attend la fin d'un job (scrutation toutes les `pollMs`). Si ASUS devient injoignable plus de 3 min → erreur. */
export async function asusWaitJob(id, { onProgress, signal, pollMs = 2500, maxDownMs = 180_000 } = {}) {
  let downSince = 0;
  for (;;) {
    if (signal?.aborted) { await asusCancelJob(id).catch(() => {}); throw new AsusError('cancelled', 'annulé'); }
    try { const j = await asusJob(id); downSince = 0; onProgress?.(j); if (['done', 'failed', 'cancelled', 'interrupted'].includes(j.status)) return j; }
    catch (e) { if (e.code === 'not_found') throw e; downSince ||= Date.now(); if (Date.now() - downSince > maxDownMs) throw new AsusError('unreachable', 'ASUS injoignable pendant plus de 3 minutes'); }
    await sleep(pollMs);
  }
}

/** Résumé pour les messages : « ASUS : 812 Go utilisables » */
export async function asusSummary() { const s = await asusStatus(); return s.up ? { up: true, usable: s.usable, free: s.free, total: s.total, jobs: s.jobs, tools: s.tools } : { up: false, reason: s.reason }; }
