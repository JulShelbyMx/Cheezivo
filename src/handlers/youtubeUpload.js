// src/handlers/youtubeUpload.js
// ─────────────────────────────────────────────────
// Publication de vidéos de la VM sur TA chaîne YouTube, via l'API officielle (YouTube Data API v3, OAuth 2.0).
// Aucune dépendance npm : fetch + envoi « resumable » par morceaux (reprend après une coupure réseau).
//
// Variables d'environnement (voir deploy/YOUTUBE-UPLOAD.md) :
//   YOUTUBE_CLIENT_ID, YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN
// ─────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/youtube/v3';
const UPLOAD_API = 'https://www.googleapis.com/upload/youtube/v3';
const CHUNK = 16 * 1024 * 1024;               // multiple de 256 Kio, exigé par YouTube
export const MAX_TITLE = 100;
export const MAX_DESCRIPTION_BYTES = 5000;
export const MAX_TAGS_CHARS = 500;
export const MAX_FILE_BYTES = 256 * 1024 ** 3;
export const MAX_DURATION_S = 12 * 3600;
export const VIDEO_MIME = { mp4: 'video/mp4', mkv: 'video/x-matroska', webm: 'video/webm', mov: 'video/quicktime' };

export const CATEGORIES = [
  ['1', 'Film & Animation'], ['2', 'Autos & Vehicles'], ['10', 'Music'], ['15', 'Pets & Animals'], ['17', 'Sports'], ['19', 'Travel & Events'],
  ['20', 'Gaming'], ['22', 'People & Blogs'], ['23', 'Comedy'], ['24', 'Entertainment'], ['25', 'News & Politics'], ['26', 'Howto & Style'],
  ['27', 'Education'], ['28', 'Science & Technology'], ['29', 'Nonprofits & Activism'],
];

/** Erreur « propre » : `code` sert à choisir un message traduit côté commande. */
export class YtError extends Error {
  constructor(code, message, detail = null) { super(message); this.name = 'YtError'; this.code = code; this.detail = detail; }
}

// Le jeton peut venir du fichier écrit par /upload renew (prioritaire), sinon du .env (youtube-auth.mjs).
const tokenFile = () => process.env.YOUTUBE_TOKEN_FILE || path.join(process.env.DATA_DIR || '/var/lib/cheesebot', 'youtube-token.json');
function savedToken() { try { const j = JSON.parse(fs.readFileSync(tokenFile(), 'utf8')); return j.refreshToken ? j : null; } catch { return null; } }
const refreshToken = () => savedToken()?.refreshToken || process.env.YOUTUBE_REFRESH_TOKEN || '';
const authDate = () => savedToken()?.authDate || process.env.YOUTUBE_AUTH_DATE || '';
export const ytConfigured = () => !!(process.env.YOUTUBE_CLIENT_ID && process.env.YOUTUBE_CLIENT_SECRET && refreshToken());

// ─── OAuth ───────────────────────────────────────────────────────────────────

let tok = { value: '', exp: 0 };
async function accessToken(force = false) {
  if (!ytConfigured()) throw new YtError('not_configured', 'YouTube is not configured');
  if (!force && tok.value && Date.now() < tok.exp - 60_000) return tok.value;
  const res = await fetch(TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20_000),
    body: new URLSearchParams({ client_id: process.env.YOUTUBE_CLIENT_ID, client_secret: process.env.YOUTUBE_CLIENT_SECRET,
      refresh_token: refreshToken(), grant_type: 'refresh_token' }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) {
    tok = { value: '', exp: 0 };
    throw new YtError(j.error === 'invalid_grant' ? 'auth_expired' : 'auth_failed', `OAuth: ${j.error ?? res.status} ${j.error_description ?? ''}`.trim());
  }
  tok = { value: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return tok.value;
}
export const resetTokenCache = () => { tok = { value: '', exp: 0 }; };

async function toYtError(res) {
  const j = await res.json().catch(() => null);
  const e = j?.error; const reason = e?.errors?.[0]?.reason ?? e?.status ?? `http_${res.status}`;
  return new YtError(String(reason), e?.message ?? `HTTP ${res.status}`, { status: res.status, body: e ?? null });
}

/** Appel API authentifié ; rafraîchit le jeton une fois si Google répond 401. */
async function gfetch(url, init = {}) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await accessToken(attempt === 1);
    const res = await fetch(url, { ...init, headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` } });
    if (res.status === 401 && attempt === 0) continue;
    return res;
  }
}

// ─── Lecture : chaîne, playlists, durée ──────────────────────────────────────

export async function channelInfo() {
  const res = await gfetch(`${API}/channels?part=snippet,status&mine=true`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw await toYtError(res);
  const c = (await res.json()).items?.[0];
  if (!c) throw new YtError('no_channel', 'No YouTube channel for this Google account');
  return { id: c.id, title: c.snippet?.title ?? '?', longUploads: c.status?.longUploadsStatus ?? null, isLinked: c.status?.isLinked ?? null, privacy: c.status?.privacyStatus ?? null };
}

let plCache = { at: 0, data: [] };
export async function listPlaylists() {
  if (Date.now() - plCache.at < 60_000) return plCache.data;
  const out = []; let pageToken = '';
  for (let i = 0; i < 4; i++) {
    const res = await gfetch(`${API}/playlists?part=snippet&mine=true&maxResults=50${pageToken ? `&pageToken=${pageToken}` : ''}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw await toYtError(res);
    const j = await res.json(); for (const p of j.items ?? []) out.push({ id: p.id, title: p.snippet?.title ?? p.id });
    if (!j.nextPageToken) break; pageToken = j.nextPageToken;
  }
  plCache = { at: Date.now(), data: out }; return out;
}

/** Durée en secondes (ffprobe), ou null si indisponible. */
export function probeDuration(file) {
  return new Promise((resolve) => {
    let out = ''; let p;
    try { p = spawn('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]); } catch { return resolve(null); }
    p.stdout.on('data', d => { out += d; }); p.on('error', () => resolve(null));
    p.on('close', () => { const n = parseFloat(out); resolve(Number.isFinite(n) ? n : null); });
    setTimeout(() => { try { p.kill(); } catch {} resolve(null); }, 15_000).unref();
  });
}

// ─── Métadonnées (validation + construction du corps de requête) ─────────────

const clean = (s) => String(s).replace(/</g, '‹').replace(/>/g, '›');   // YouTube refuse < et > dans titre/description

/**
 * @param {object} o title, description, tags[], categoryId, privacy, publishAt(Date|null), madeForKids, language, license,
 *                   embeddable, publicStats, synthetic, paidPromotion, recordingDate('YYYY-MM-DD'|null)
 * @returns {{ body:object, parts:string, forcedPrivate:boolean }}
 */
export function buildMetadata(o) {
  const title = clean((o.title ?? '').trim());
  if (!title) throw new YtError('invalid_title', 'Title is required');
  if ([...title].length > MAX_TITLE) throw new YtError('invalid_title', `Title too long (${[...title].length}/${MAX_TITLE})`);
  const description = clean(o.description ?? '');
  if (Buffer.byteLength(description, 'utf8') > MAX_DESCRIPTION_BYTES) throw new YtError('invalid_description', 'Description too long (5000 bytes max)');
  const tags = [...new Set((o.tags ?? []).map(t => clean(t).trim()).filter(Boolean))];
  const tagChars = tags.reduce((n, t) => n + [...t].length + (t.includes(' ') ? 2 : 0), 0) + Math.max(0, tags.length - 1);
  if (tagChars > MAX_TAGS_CHARS) throw new YtError('invalid_tags', `Tags too long (${tagChars}/${MAX_TAGS_CHARS} characters)`);
  if (!['public', 'unlisted', 'private'].includes(o.privacy ?? 'private')) throw new YtError('invalid_privacy', 'Invalid privacy');
  if (o.language && !/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(o.language)) throw new YtError('invalid_language', 'Invalid language code');
  if (o.recordingDate && !/^\d{4}-\d{2}-\d{2}$/.test(o.recordingDate)) throw new YtError('invalid_recording_date', 'Invalid recording date');

  let privacyStatus = o.privacy ?? 'private'; let forcedPrivate = false;
  const status = {
    embeddable: o.embeddable ?? true, license: o.license === 'creativeCommon' ? 'creativeCommon' : 'youtube',
    publicStatsViewable: o.publicStats ?? true, selfDeclaredMadeForKids: o.madeForKids ?? false, containsSyntheticMedia: o.synthetic ?? false,
  };
  if (o.publishAt) {
    if (!(o.publishAt instanceof Date) || o.publishAt.getTime() < Date.now() + 15 * 60_000) throw new YtError('invalid_publish_at', 'The scheduled time must be at least 15 minutes in the future');
    if (privacyStatus !== 'private') forcedPrivate = true;   // YouTube exige « privée » + date de publication
    privacyStatus = 'private'; status.publishAt = o.publishAt.toISOString();
  }
  status.privacyStatus = privacyStatus;
  const body = { snippet: { title, description, categoryId: String(o.categoryId ?? '22'), ...(tags.length ? { tags } : {}), ...(o.language ? { defaultLanguage: o.language } : {}) }, status };
  const parts = ['snippet', 'status'];
  if (o.recordingDate) { body.recordingDetails = { recordingDate: `${o.recordingDate}T00:00:00Z` }; parts.push('recordingDetails'); }
  if (o.paidPromotion) { body.paidProductPlacementDetails = { hasPaidProductPlacement: true }; parts.push('paidProductPlacementDetails'); }
  return { body, parts: parts.join(','), forcedPrivate };
}

// ─── Envoi « resumable » ─────────────────────────────────────────────────────

const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(new YtError('cancelled', 'Cancelled')); }, { once: true }); });

async function initSession({ size, mime, body, parts, notifySubscribers, signal }) {
  const url = `${UPLOAD_API}/videos?uploadType=resumable&part=${encodeURIComponent(parts)}&notifySubscribers=${notifySubscribers ? 'true' : 'false'}`;
  const res = await gfetch(url, { method: 'POST', signal, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': mime } });
  if (!res.ok) throw await toYtError(res);
  const loc = res.headers.get('location'); if (!loc) throw new YtError('no_session', 'No upload session returned by YouTube');
  return loc;
}

/** Combien d'octets YouTube a déjà reçus (null = terminé, la réponse finale est dans `done`). */
async function queryProgress(sessionUrl, size, signal) {
  const res = await fetch(sessionUrl, { method: 'PUT', signal, headers: { 'Content-Range': `bytes */${size}`, 'Content-Length': '0' } });
  if (res.status === 308) { const r = /bytes=0-(\d+)/.exec(res.headers.get('range') ?? ''); return { offset: r ? +r[1] + 1 : 0 }; }
  if (res.status === 200 || res.status === 201) return { done: await res.json() };
  if (res.status === 404 || res.status === 410) throw new YtError('session_expired', 'Upload session expired');
  throw await toYtError(res);
}

/**
 * Envoie le fichier. onProgress({sent,total}) est appelé après chaque morceau.
 * @returns la ressource « video » renvoyée par YouTube (id, status, …)
 */
export async function uploadVideo({ filePath, body, parts, notifySubscribers = true, onProgress = () => {}, signal }) {
  const st = fs.statSync(filePath); const size = st.size;
  if (!size) throw new YtError('empty_file', 'Empty file');
  if (size > MAX_FILE_BYTES) throw new YtError('file_too_big', 'File larger than 256 GB');
  const mime = VIDEO_MIME[path.extname(filePath).slice(1).toLowerCase()] ?? 'application/octet-stream';
  const sessionUrl = await initSession({ size, mime, body, parts, notifySubscribers, signal });
  const fh = await fs.promises.open(filePath, 'r');
  try {
    let offset = 0; let failures = 0; const buf = Buffer.allocUnsafe(Math.min(CHUNK, size));
    while (offset < size) {
      if (signal?.aborted) throw new YtError('cancelled', 'Cancelled');
      const len = Math.min(CHUNK, size - offset);
      const { bytesRead } = await fh.read(buf, 0, len, offset);
      if (bytesRead !== len) throw new YtError('file_changed', 'The file changed during the upload');
      let res;
      try {
        res = await fetch(sessionUrl, { method: 'PUT', signal, body: buf.subarray(0, len), headers: { 'Content-Range': `bytes ${offset}-${offset + len - 1}/${size}` } });
      } catch (e) {
        if (e instanceof YtError || signal?.aborted) throw new YtError('cancelled', 'Cancelled');
        res = null;
      }
      if (res && (res.status === 200 || res.status === 201)) { onProgress({ sent: size, total: size }); return await res.json(); }
      if (res && res.status === 308) { const r = /bytes=0-(\d+)/.exec(res.headers.get('range') ?? ''); offset = r ? +r[1] + 1 : offset + len; failures = 0; onProgress({ sent: offset, total: size }); continue; }
      // erreur réseau ou 5xx : on demande à YouTube où il en est, puis on reprend
      if (res && res.status < 500 && res.status !== 429 && res.status !== 408) throw await toYtError(res);
      if (++failures > 8) throw new YtError('network', 'Network failure during the upload (8 attempts)');
      await sleep(Math.min(60_000, 2000 * 2 ** failures), signal);
      try {
        const q = await queryProgress(sessionUrl, size, signal);
        if (q.done) { onProgress({ sent: size, total: size }); return q.done; }
        offset = q.offset;
      } catch (e) { if (e instanceof YtError && e.code !== 'network') throw e; }
    }
    throw new YtError('no_response', 'YouTube did not confirm the upload');
  } finally { await fh.close(); }
}

// ─── Après l'envoi : miniature, playlist ─────────────────────────────────────

export async function setThumbnail(videoId, data, mime) {
  const res = await gfetch(`${UPLOAD_API}/thumbnails/set?videoId=${encodeURIComponent(videoId)}&uploadType=media`, { method: 'POST', body: data, headers: { 'Content-Type': mime }, signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw await toYtError(res);
}

export async function addToPlaylist(videoId, playlistId) {
  const res = await gfetch(`${API}/playlistItems?part=snippet`, { method: 'POST', signal: AbortSignal.timeout(30_000), headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ snippet: { playlistId, resourceId: { kind: 'youtube#video', videoId } } }) });
  if (!res.ok) throw await toYtError(res);
}

// ─── Dates ───────────────────────────────────────────────────────────────────

function tzOffsetMs(utcMs, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(utcMs)).filter(x => x.type !== 'literal').map(x => [x.type, +x.value]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - utcMs;
}
/** « 2026-12-25 18:30 » ou « 25/12/2026 18:30 » ou « 25/12 18:30 » (heure du serveur Discord) → Date UTC, ou null si illisible. */
export function parseSchedule(text, tz = 'UTC', now = new Date()) {
  const s = String(text).trim(); let y; let mo; let d; let h; let mi; let m; let yearGiven = true;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(s))) [, y, mo, d, h, mi] = m.map(Number);
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})$/.exec(s))) [, d, mo, y, h, mi] = m.map(Number);
  else if ((m = /^(\d{1,2})\/(\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(s))) { [, d, mo, h, mi] = m.map(Number); y = now.getUTCFullYear(); yearGiven = false; }
  else return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d) return null;
  const toUtc = (yy) => { const g = Date.UTC(yy, mo - 1, d, h, mi); let t = g - tzOffsetMs(g, tz); t = g - tzOffsetMs(t, tz); return new Date(t); };   // 2 passes : gère l'heure d'été
  let out = toUtc(y);
  if (!yearGiven && out.getTime() < now.getTime()) out = toUtc(y + 1);   // sans année : la prochaine occurrence
  return out;
}

// ─── Mode « Test » de Google : l'accès expire au bout de 7 jours ─────────────

/** Jours restants avant l'expiration de l'accès Google (null = pas de suivi : mode production ou date inconnue). */
export function tokenDaysLeft(now = Date.now()) {
  const life = Number(process.env.YOUTUBE_TOKEN_DAYS ?? 7); const since = Date.parse(authDate());
  if (!(life > 0) || Number.isNaN(since)) return null;
  return life - (now - since) / 86_400_000;
}

let lastReminder = 0;
/** À appeler chaque heure : prévient le propriétaire en message privé quand l'accès Google va expirer. */
export async function checkYoutubeTokenReminder(client, ownerId) {
  if (!ytConfigured()) return;
  const left = tokenDaysLeft(); if (left === null || left > 1.2) return;
  if (Date.now() - lastReminder < 20 * 3600_000) return;
  lastReminder = Date.now();
  const msg = left > 0
    ? `⏳ **YouTube** : l'accès de ton bot à ta chaîne expire dans environ **${Math.max(1, Math.round(left * 24))} h**. Pour le renouveler (1 minute), tape \`/upload renew\` sur Discord.`
    : '⚠️ **YouTube** : l\'accès de ton bot à ta chaîne a probablement expiré (mode « Test » de Google, 7 jours). Pour le renouveler (1 minute), tape `/upload renew` sur Discord.';
  try { const u = await client.users.fetch(ownerId); await u.send(msg); } catch (e) { console.error('[Upload] Rappel YouTube impossible :', e.message); }
}

// ─── Renouvellement depuis Discord (/upload renew) ───────────────────────────
const REDIRECT = 'http://127.0.0.1:8085';
const b64u = (b) => Buffer.from(b).toString('base64url');
let pending = null;   // { state, verifier, at }

/** Étape 1 : lien à ouvrir pour autoriser le bot (valable 15 minutes). */
export function startOAuth() {
  if (!process.env.YOUTUBE_CLIENT_ID || !process.env.YOUTUBE_CLIENT_SECRET) throw new YtError('not_configured', 'YOUTUBE_CLIENT_ID / YOUTUBE_CLIENT_SECRET missing');
  const verifier = b64u(crypto.randomBytes(48)); const state = b64u(crypto.randomBytes(16));
  pending = { state, verifier, at: Date.now() };
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  for (const [k, v] of Object.entries({ client_id: process.env.YOUTUBE_CLIENT_ID, redirect_uri: REDIRECT, response_type: 'code', access_type: 'offline', prompt: 'consent', include_granted_scopes: 'false',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.force-ssl', state, code_challenge: b64u(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256' })) u.searchParams.set(k, v);
  return u.toString();
}

/** Étape 2 : l'adresse collée (page « impossible d'accéder à ce site ») → échange du code, enregistrement du nouvel accès. Retourne le nom de la chaîne (ou null). */
export async function finishOAuth(pasted) {
  if (!pending || Date.now() - pending.at > 15 * 60_000) throw new YtError('oauth_expired', 'Link expired: start again');
  let u; try { u = new URL(String(pasted).trim()); } catch { throw new YtError('oauth_bad_url', 'Not a valid address'); }
  if (u.searchParams.get('error')) throw new YtError('oauth_denied', u.searchParams.get('error'));
  if (u.searchParams.get('state') !== pending.state) throw new YtError('oauth_state', 'This address does not match the current request');
  const code = u.searchParams.get('code'); if (!code) throw new YtError('oauth_bad_url', 'No code in this address');
  const res = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(20_000),
    body: new URLSearchParams({ client_id: process.env.YOUTUBE_CLIENT_ID, client_secret: process.env.YOUTUBE_CLIENT_SECRET, code, code_verifier: pending.verifier, grant_type: 'authorization_code', redirect_uri: REDIRECT }) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.refresh_token) throw new YtError('auth_failed', `${j.error ?? res.status} ${j.error_description ?? ''}`.trim());
  pending = null;
  const file = tokenFile(); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ refreshToken: j.refresh_token, authDate: new Date().toISOString() }), { mode: 0o600 }); fs.renameSync(`${file}.tmp`, file);
  resetTokenCache();
  try { return (await channelInfo()).title; } catch { return null; }
}
