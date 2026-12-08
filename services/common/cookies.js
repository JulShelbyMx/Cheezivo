// services/common/cookies.js — UNE seule façon de trouver les cookies d'une plateforme, partagée par le bot (/download), l'agent ASUS et Cheezivo Tools.
// Réutilise la configuration EXISTANTE (YOUTUBE_COOKIES_FILE, TWITCH_COOKIES_FILE, YTDLP_COOKIES_FILE…) : rien à ressaisir, rien à envoyer à chaque fois.
// Le contenu des cookies n'est jamais journalisé ni stocké ailleurs : on travaille sur une COPIE temporaire (0600) effacée juste après,
// ce qui protège aussi le fichier d'origine (yt-dlp réécrit le fichier de cookies qu'on lui donne).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = () => process.env.DATA_DIR || '/var/lib/cheesebot';
const AUTH_NAMES = { youtube: ['__Secure-3PSID', '__Secure-1PSID', 'SID', 'LOGIN_INFO'] };

/** Fichiers candidats, du plus précis au plus général. */
export function cookieCandidates(platformId, env = process.env) {
  const P = String(platformId || '').toUpperCase(); const list = [env[`YTDLP_COOKIES_${P}`]];
  if (platformId === 'youtube') list.push(env.YOUTUBE_COOKIES_FILE, path.join(DATA_DIR(), 'youtube-cookies.txt'));
  if (platformId === 'twitch') list.push(env.TWITCH_COOKIES_FILE, path.join(DATA_DIR(), 'twitch-cookies.txt'));
  list.push(env.YTDLP_COOKIES_FILE);
  return [...new Set(list.filter(Boolean))];
}

/** Analyse un cookies.txt (format Netscape) sans en divulguer le contenu. */
export function inspectCookies(text, platformId, now = Date.now() / 1000) {
  const rows = String(text).split(/\r?\n/).map(l => (l.startsWith('#HttpOnly_') ? l.slice(10) : l)).filter(l => l && !l.startsWith('#')).map(l => l.split('\t')).filter(c => c.length >= 7);
  if (!rows.length) return { valid: false, count: 0, reason: 'format' };
  const names = AUTH_NAMES[platformId]; if (!names) return { valid: true, count: rows.length };
  const auth = rows.filter(c => names.includes(c[5])); const live = auth.filter(c => Number(c[4]) === 0 || Number(c[4]) > now);
  return { valid: true, count: rows.length, hasAuth: auth.length > 0, authValid: live.length > 0, reason: !auth.length ? 'no_login' : live.length ? null : 'expired' };
}

/** @returns {{file:string, text:string, info:object}|null} — null si aucun cookies lisible. */
export function loadCookies(platformId, env = process.env) {
  for (const f of cookieCandidates(platformId, env)) {
    try { const text = fs.readFileSync(f, 'utf8'); if (text.length > 0 && text.length < 400_000) { const info = inspectCookies(text, platformId); if (info.valid) return { file: f, text, info }; } } catch { /* absent ou illisible : on essaie le suivant */ }
  }
  return null;
}

/** Écrit une copie temporaire (0600) ; retourne { file, cleanup }. `text` peut venir d'ailleurs (ex. envoyé par Oracle à l'agent). */
export function cookieCopy(text, dir = os.tmpdir()) {
  if (!text) return { file: null, cleanup() {} };
  fs.mkdirSync(dir, { recursive: true }); const file = path.join(dir, `ck-${crypto.randomBytes(6).toString('hex')}.txt`); fs.writeFileSync(file, text, { mode: 0o600 });
  return { file, cleanup() { try { fs.rmSync(file, { force: true }); } catch { /* déjà parti */ } } };
}

const COOKIE_SENSITIVE = new Set(['bot_check', 'login_required', 'age', 'members_only', 'cookies_stale']);
/** Si des cookies SONT configurés mais refusés, on le dit clairement (au lieu de redemander « d'ajouter un cookies.txt »). */
export function remapCookieError(errCode, ck) {
  if (!ck || !COOKIE_SENSITIVE.has(errCode)) return errCode;
  return ck.info?.reason === 'expired' ? 'cookies_expired' : 'cookies_rejected';
}
