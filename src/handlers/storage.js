// src/handlers/storage.js
// ─────────────────────────────────────────────────────────────────────────────
// Couche de stockage des enregistrements Twitch.
//
// Deux destinations possibles, combinables :
//   • "local" : le disque de la VM Oracle (200 Go Always Free). C'est le mode
//     par défaut depuis la migration Oracle — la VM a ~10x plus de place que
//     3 comptes Backblaze gratuits réunis, et zéro appel réseau.
//   • "b2"    : Backblaze B2 (10 Go gratuits par compte, rotation sur 3 comptes
//     max). Sert maintenant de COPIE HORS-SITE optionnelle, plus de stockage
//     principal.
//
// Choix via RECORD_STORAGE = local | b2 | both   (défaut : local)
//
// GARDE-FOUS (le but : ne JAMAIS remplir le disque et ne JAMAIS rien payer)
//   1. Plafond dur sur le dossier des VODs      → RECORD_LOCAL_MAX_GB
//   2. Plancher d'espace libre sur le système   → RECORD_LOCAL_MIN_FREE_GB
//   3. Rétention par ancienneté (optionnelle)   → RECORD_RETENTION_DAYS
//   4. Seuil par compte B2 avant rotation       → B2_SAFE_THRESHOLD_GB
//   Quand un plafond est atteint : soit on supprime les sessions les plus
//   anciennes (politique "rotate", par défaut), soit on refuse de démarrer un
//   nouvel enregistrement (politique "stop"). Dans les deux cas on prévient
//   sur Discord. On ne dépasse jamais silencieusement.
// ─────────────────────────────────────────────────────────────────────────────

import fs from 'fs';
import path from 'path';
import os from 'os';
import https from 'https';
import { spawn } from 'child_process';
import { M } from '../utils/lang.js';

// ─── Configuration ───────────────────────────────────────────────────────────

const RAW_MODE = (process.env.RECORD_STORAGE || 'local').toLowerCase().trim();
export const STORAGE_MODE = ['local', 'b2', 'both'].includes(RAW_MODE) ? RAW_MODE : 'local';
export const LOCAL_ENABLED = STORAGE_MODE === 'local' || STORAGE_MODE === 'both';
const B2_MODE_ENABLED = STORAGE_MODE === 'b2' || STORAGE_MODE === 'both';

/** Dossier de travail : segments bruts en cours de traitement (éphémère). */
export const WORK_DIR = process.env.RECORD_WORK_DIR
  || path.join(os.tmpdir(), 'cheesebot-work');

/** Dossier final des enregistrements conservés (mode local). */
export const VOD_DIR = process.env.RECORD_LOCAL_DIR || '/var/lib/cheesebot/vods';

/**
 * Sous-dossiers séparés pour ne jamais mélanger deux natures de fichiers
 * bien différentes :
 *   • RECORD_DIR   : captures automatiques d'un live en cours (recorder.js)
 *   • DOWNLOAD_DIR : VOD téléchargées à la demande via /alertes download
 * La rotation automatique par quota ne touche JAMAIS DOWNLOAD_DIR : un
 * enregistrement live est jetable et remplacé par le suivant, une VOD
 * téléchargée à la main est un choix explicite qu'on ne supprime pas tout
 * seul dans le dos de la personne.
 */
export const RECORD_DIR = path.join(VOD_DIR, 'record');
export const DOWNLOAD_DIR = path.join(VOD_DIR, 'download');
/** Téléchargements YouTube à la demande (/youtube download). Même règle que DOWNLOAD_DIR. */
export const YOUTUBE_DIR = path.join(VOD_DIR, 'youtube');
/** Zone de travail des téléchargements YouTube : dans VOD_DIR (donc comptée dans le quota, même disque → déplacement instantané). */
export const YOUTUBE_TMP_DIR = path.join(VOD_DIR, '.tmp-youtube');

const GB = 1024 ** 3;

const LOCAL_MAX_BYTES = parseFloat(process.env.RECORD_LOCAL_MAX_GB || '100') * GB;
const LOCAL_MIN_FREE_BYTES = parseFloat(process.env.RECORD_LOCAL_MIN_FREE_GB || '10') * GB;
const RETENTION_DAYS = parseInt(process.env.RECORD_RETENTION_DAYS || '0', 10);
const FULL_POLICY = (process.env.RECORD_LOCAL_FULL_POLICY || 'rotate').toLowerCase() === 'stop'
  ? 'stop' : 'rotate';

const B2_SAFE_THRESHOLD_BYTES = parseFloat(process.env.B2_SAFE_THRESHOLD_GB || '9') * GB;

export const CONFIG = {
  mode: STORAGE_MODE,
  vodDir: VOD_DIR,
  workDir: WORK_DIR,
  localMaxBytes: LOCAL_MAX_BYTES,
  localMinFreeBytes: LOCAL_MIN_FREE_BYTES,
  retentionDays: RETENTION_DAYS,
  fullPolicy: FULL_POLICY,
};

// ─── Utilitaires disque ──────────────────────────────────────────────────────

export function humanBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n >= GB) return `${(n / GB).toFixed(2)} Go`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(0)} Mo`;
  return `${(n / 1024).toFixed(0)} Ko`;
}

export function ensureDirs() {
  for (const dir of [WORK_DIR, ...(LOCAL_ENABLED ? [RECORD_DIR, DOWNLOAD_DIR, YOUTUBE_DIR] : [])]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      console.error(`[Storage] Cannot create ${dir}: ${e.message}`);
    }
  }
}

/** Espace réellement libre sur le système de fichiers qui héberge les VODs. */
export function freeSpaceBytes(dir = VOD_DIR) {
  // On remonte jusqu'au premier dossier parent qui existe : au tout premier
  // démarrage, VOD_DIR peut ne pas encore être créé.
  let target = path.resolve(dir);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(target)) break;
    const parent = path.dirname(target);
    if (parent === target) break;
    target = parent;
  }
  try {
    const st = fs.statfsSync(target);
    return st.bavail * st.bsize;
  } catch {
    return Number.POSITIVE_INFINITY; // pas de statfs → on ne bloque pas inutilement
  }
}

function dirSizeBytes(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isDirectory()) total += dirSizeBytes(full);
      else total += fs.statSync(full).size;
    } catch { /* fichier supprimé entre-temps */ }
  }
  return total;
}

export function vodDirSizeBytes() {
  return LOCAL_ENABLED ? dirSizeBytes(VOD_DIR) : 0;
}

/**
 * Liste les sessions locales (dossiers VOD_DIR/<login>/<label>/) triées de la
 * plus ancienne à la plus récente. Sert à la rétention et au /alertes storage.
 */
export function listLocalSessions() {
  const out = [];
  let logins;
  try {
    logins = fs.readdirSync(RECORD_DIR, { withFileTypes: true }).filter(d => d.isDirectory());
  } catch {
    return out;
  }
  for (const loginDir of logins) {
    const loginPath = path.join(RECORD_DIR, loginDir.name);
    let labels;
    try {
      labels = fs.readdirSync(loginPath, { withFileTypes: true }).filter(d => d.isDirectory());
    } catch { continue; }
    for (const labelDir of labels) {
      const full = path.join(loginPath, labelDir.name);
      let mtime = 0;
      try { mtime = fs.statSync(full).mtimeMs; } catch { continue; }
      out.push({
        login: loginDir.name,
        label: labelDir.name,
        dir: full,
        size: dirSizeBytes(full),
        mtime,
      });
    }
  }
  return out.sort((a, b) => a.mtime - b.mtime);
}

// ─── Rétention locale ────────────────────────────────────────────────────────

/**
 * Applique la politique de rétention. Appelée au démarrage, périodiquement,
 * et avant chaque nouvel enregistrement.
 *
 * @param {(msg: string) => void} notify  pour prévenir sur Discord
 * @param {Set<string>} protectedDirs     sessions en cours (jamais supprimées)
 * @returns {{ freed: number, deleted: string[], used: number, free: number, blocked: boolean }}
 */
export function enforceRetention(notify = () => {}, protectedDirs = new Set()) {
  const result = { freed: 0, deleted: [], used: 0, free: 0, blocked: false };
  if (!LOCAL_ENABLED) return result;

  let sessions = listLocalSessions();

  // 1. Rétention par ancienneté
  if (RETENTION_DAYS > 0) {
    const cutoff = Date.now() - RETENTION_DAYS * 86400_000;
    for (const s of sessions) {
      if (s.mtime >= cutoff || protectedDirs.has(s.dir)) continue;
      if (removeSession(s)) {
        result.freed += s.size;
        result.deleted.push(`${s.login}/${s.label}`);
      }
    }
    sessions = listLocalSessions();
  }

  // 2. Plafond de taille + plancher d'espace libre
  // "used" compte le TOTAL (enregistrements live + VOD téléchargées), parce
  // que c'est le même disque et le même plafond. Seules les sessions
  // d'enregistrement live sont supprimables automatiquement : une VOD
  // téléchargée à la main ne part jamais toute seule.
  let used = vodDirSizeBytes();
  let free = freeSpaceBytes();

  const overQuota = () => used > LOCAL_MAX_BYTES || free < LOCAL_MIN_FREE_BYTES;

  if (overQuota() && FULL_POLICY === 'rotate') {
    for (const s of sessions) {
      if (!overQuota()) break;
      if (protectedDirs.has(s.dir)) continue; // jamais la session en cours
      if (removeSession(s)) {
        used -= s.size;
        free += s.size;
        result.freed += s.size;
        result.deleted.push(`${s.login}/${s.label}`);
      }
    }
  }

  result.used = used;
  result.free = free;
  result.blocked = overQuota();

  if (result.deleted.length) {
    console.log(`[Storage] Automatic cleanup: ${result.deleted.length} old session(s) deleted (${humanBytes(result.freed)} freed).`);
    notify(M('rec_cleanup', { n: result.deleted.length, freed: humanBytes(result.freed), list: result.deleted.slice(0, 10).join('`, `') }));
  }

  if (result.blocked) {
    console.warn('[Storage] Storage ceiling still reached after cleanup.');
  }

  return result;
}

function removeSession(session) {
  try {
    fs.rmSync(session.dir, { recursive: true, force: true });
    // supprime le dossier du streamer s'il est devenu vide
    try {
      const parent = path.dirname(session.dir);
      if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
    } catch { /* pas grave */ }
    console.log(`[Storage] Session deleted: ${session.login}/${session.label} (${humanBytes(session.size)})`);
    return true;
  } catch (e) {
    console.error(`[Storage] Suppression impossible de ${session.dir} : ${e.message}`);
    return false;
  }
}

/**
 * Vérifie qu'on a assez de place pour démarrer un enregistrement.
 * Nettoie d'abord si besoin. Renvoie { ok, reason }.
 */
export function checkSpaceBeforeStart(notify = () => {}, protectedDirs = new Set()) {
  if (!LOCAL_ENABLED) {
    return { ok: true, reason: null };
  }
  const r = enforceRetention(notify, protectedDirs);
  if (r.blocked) {
    return {
      ok: false,
      reason: M(FULL_POLICY === 'stop' ? 'st_full_stop' : 'st_full_blocked',
        { used: humanBytes(r.used), max: humanBytes(LOCAL_MAX_BYTES), free: humanBytes(r.free) }),
    };
  }
  return { ok: true, reason: null };
}

// ─── Stockage local : écriture des segments ──────────────────────────────────

export function localSessionDir(login, label) {
  const dir = path.join(RECORD_DIR, login, label);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ─── VOD téléchargées à la demande (/alertes download) ────────────────────────
// Complètement séparées des enregistrements live : dossier différent, jamais
// touchées par la rotation automatique, gestion manuelle (FileZilla) assumée.

/** Chemin final d'un téléchargement, en s'assurant que le dossier existe. */
export function downloadFilePath(filename) {
  fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
  return path.join(DOWNLOAD_DIR, filename);
}

/** Liste les VOD déjà téléchargées, la plus récente en premier. */
export function listDownloads() {
  let files;
  try {
    files = fs.readdirSync(DOWNLOAD_DIR, { withFileTypes: true }).filter(f => f.isFile());
  } catch {
    return [];
  }
  return files
    .map(f => {
      const full = path.join(DOWNLOAD_DIR, f.name);
      let stat;
      try { stat = fs.statSync(full); } catch { return null; }
      return { name: f.name, path: full, size: stat.size, mtime: stat.mtimeMs };
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
}

/** Évite de re-télécharger deux fois la même VOD (recherche par [vodId] dans le nom). */
export function findExistingDownload(vodId) {
  return listDownloads().find(f => f.name.includes(`[${vodId}]`)) || null;
}

// ─── Téléchargements YouTube ─────────────────────────────────────────────────

/** Liste les fichiers YouTube (dossier racine + 1 niveau de sous-dossiers = playlists), récents d'abord. */
export function listYoutubeFiles() {
  const out = [];
  const scan = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isFile()) {
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        out.push({ name: e.name, path: full, rel: path.relative(YOUTUBE_DIR, full), size: st.size, mtime: st.mtimeMs });
      } else if (e.isDirectory() && depth < 1) {
        scan(full, depth + 1);
      }
    }
  };
  scan(YOUTUBE_DIR, 0);
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** Retrouve un téléchargement existant : même [id], même extension, même variante (qualité…). */
export function findExistingYoutube(videoId, ext, tag = '') {
  return listYoutubeFiles().find(f =>
    f.name.includes(`[${videoId}]`)
    && f.name.toLowerCase().endsWith(`.${ext.toLowerCase()}`)
    && (!tag || f.name.includes(tag))
  ) || null;
}

/**
 * Octets qu'un téléchargement peut encore consommer sans violer ni le plafond
 * RECORD_LOCAL_MAX_GB ni le plancher d'espace libre RECORD_LOCAL_MIN_FREE_GB.
 */
export function downloadBudgetBytes() {
  if (!LOCAL_ENABLED) return 0;
  const byQuota = LOCAL_MAX_BYTES - vodDirSizeBytes();
  const byDisk = freeSpaceBytes() - LOCAL_MIN_FREE_BYTES;
  return Math.max(0, Math.min(byQuota, byDisk));
}

/**
 * Ajoute un segment MPEG-TS à la fin du fichier de session.
 * Le format TS se concatène octet par octet sans ré-encodage ni perte : le
 * fichier reste lisible même si le bot crashe en plein milieu.
 */
export function appendChunkLocally(sessionFile, chunkPath) {
  const data = fs.readFileSync(chunkPath);
  fs.appendFileSync(sessionFile, data);
  return data.length;
}

/**
 * Remuxe le .ts final en .mp4 (copie brute, ~0 % CPU, pas de ré-encodage).
 * En cas d'échec on garde le .ts, qui reste parfaitement lisible (VLC, MPV,
 * navigateurs récents) — on ne perd jamais l'enregistrement.
 */
export function finalizeLocalSession(sessionFile) {
  return new Promise((resolve) => {
    if (!fs.existsSync(sessionFile)) return resolve(null);
    let size = 0;
    try { size = fs.statSync(sessionFile).size; } catch { return resolve(null); }
    if (size < 200_000) { // quasi vide → on jette
      try { fs.unlinkSync(sessionFile); } catch {}
      return resolve(null);
    }

    const mp4Path = sessionFile.replace(/\.ts$/, '.mp4');
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-fflags', '+genpts',
      '-i', sessionFile,
      '-c', 'copy',
      '-movflags', '+faststart',
      mp4Path,
    ];
    const ff = spawn('ffmpeg', args);
    let errOut = '';
    ff.stderr.on('data', d => { errOut += d.toString(); });

    ff.on('close', (code) => {
      let mp4Size = 0;
      try { mp4Size = fs.statSync(mp4Path).size; } catch {}
      if (code === 0 && mp4Size > size * 0.5) {
        try { fs.unlinkSync(sessionFile); } catch {}
        console.log(`[Storage] Remux done: ${path.basename(mp4Path)} (${humanBytes(mp4Size)})`);
        resolve(mp4Path);
      } else {
        try { if (mp4Size) fs.unlinkSync(mp4Path); } catch {}
        console.warn(`[Storage] mp4 remux failed (code ${code}), the .ts is kept as is. ${errOut.slice(-300)}`);
        resolve(sessionFile);
      }
    });
    ff.on('error', (e) => {
      console.warn(`[Storage] ffmpeg not found for the remux (${e.message}), the .ts is kept.`);
      resolve(sessionFile);
    });
  });
}

// ─── Backblaze B2 (optionnel : copie hors-site) ──────────────────────────────

function loadB2Accounts() {
  if (!B2_MODE_ENABLED) return [];
  const accounts = [];
  for (const i of [1, 2, 3]) {
    const suffix = i === 1 ? '' : `_${i}`;
    const keyId = process.env[`B2_KEY_ID${suffix}`];
    const appKey = process.env[`B2_APPLICATION_KEY${suffix}`];
    const bucketId = process.env[`B2_BUCKET_ID${suffix}`];
    if (keyId && appKey && bucketId) {
      accounts.push({ index: i, keyId, appKey, bucketId, authPromise: null, usageBytes: null, seeding: null });
    }
  }
  return accounts;
}

const B2_ACCOUNTS = loadB2Accounts();
export const B2_ENABLED = B2_ACCOUNTS.length > 0;

let lastActiveAccountIndex = null;
let allAccountsExhaustedNotified = false;

function b2Authorize(account) {
  if (!account.authPromise) {
    const basic = Buffer.from(`${account.keyId}:${account.appKey}`).toString('base64');
    account.authPromise = fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
      headers: { Authorization: `Basic ${basic}` },
    })
      .then(async (res) => {
        const rawText = await res.text();
        if (!res.ok) throw new Error(`b2_authorize_account HTTP ${res.status} : ${rawText.slice(0, 300)}`);
        let json;
        try { json = JSON.parse(rawText); } catch { throw new Error('b2_authorize_account response is not JSON'); }
        const apiUrl = json.apiInfo?.storageApi?.apiUrl || json.apiUrl;
        const authToken = json.authorizationToken;
        if (!apiUrl || !authToken) throw new Error('Unexpected b2_authorize_account response');
        return { apiUrl, authToken };
      })
      .catch((e) => { account.authPromise = null; throw e; });
  }
  return account.authPromise;
}

async function b2GetUploadUrl(account) {
  const { apiUrl, authToken } = await b2Authorize(account);
  const res = await fetch(`${apiUrl}/b2api/v2/b2_get_upload_url`, {
    method: 'POST',
    headers: { Authorization: authToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ bucketId: account.bucketId }),
  });
  if (res.status === 401) account.authPromise = null;
  if (!res.ok) throw new Error(`b2_get_upload_url failed (HTTP ${res.status})`);
  return res.json();
}

function b2UploadStream(uploadUrl, uploadAuthToken, localPath, remoteFileName) {
  return new Promise((resolve, reject) => {
    const size = fs.statSync(localPath).size;
    const req = https.request(new URL(uploadUrl), {
      method: 'POST',
      headers: {
        Authorization: uploadAuthToken,
        'Content-Type': 'b2/x-auto',
        'Content-Length': size,
        'X-Bz-File-Name': encodeURIComponent(remoteFileName),
        'X-Bz-Content-Sha1': 'do_not_verify',
      },
    }, (res) => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error(`Upload B2 HTTP ${res.statusCode} : ${body.slice(0, 200)}`));
      });
    });
    req.on('error', reject);
    fs.createReadStream(localPath).pipe(req);
  });
}

async function seedAccountUsage(account) {
  if (account.usageBytes !== null) return account.usageBytes;
  if (account.seeding) return account.seeding;

  account.seeding = (async () => {
    try {
      const { apiUrl, authToken } = await b2Authorize(account);
      let total = 0;
      let startFileName;
      do {
        const res = await fetch(`${apiUrl}/b2api/v2/b2_list_file_names`, {
          method: 'POST',
          headers: { Authorization: authToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ bucketId: account.bucketId, maxFileCount: 10000, startFileName }),
        });
        if (!res.ok) throw new Error(`b2_list_file_names HTTP ${res.status}`);
        const json = await res.json();
        for (const f of json.files || []) total += f.contentLength || 0;
        startFileName = json.nextFileName || undefined;
      } while (startFileName);
      account.usageBytes = total;
      console.log(`[Storage] [B2] Account ${account.index}: ${humanBytes(total)} used`);
      return total;
    } catch (e) {
      console.error(`[Storage] [B2] Account ${account.index}: cannot measure (${e.message}). Treated as full as a precaution.`);
      account.usageBytes = B2_SAFE_THRESHOLD_BYTES;
      return account.usageBytes;
    } finally {
      account.seeding = null;
    }
  })();

  return account.seeding;
}

async function selectB2Account(incomingFileSize = 0) {
  for (const account of B2_ACCOUNTS) {
    const usage = await seedAccountUsage(account);
    if (usage + incomingFileSize < B2_SAFE_THRESHOLD_BYTES) {
      if (lastActiveAccountIndex !== account.index) {
        console.log(lastActiveAccountIndex === null
          ? `[Storage] [B2] Utilisation du compte ${account.index}`
          : `[Storage] [B2] Compte ${lastActiveAccountIndex} proche du seuil → passage au compte ${account.index}`);
        lastActiveAccountIndex = account.index;
      }
      allAccountsExhaustedNotified = false;
      return account;
    }
  }
  return null;
}

/** Envoie un fichier sur B2. Ne supprime rien : le nettoyage est géré ailleurs. */
export async function uploadToB2(localPath, remoteFileName, notify = () => {}) {
  if (!B2_ENABLED) return false;
  let fileSize = 0;
  try { fileSize = fs.statSync(localPath).size; } catch { return false; }

  const account = await selectB2Account(fileSize);
  if (!account) {
    if (!allAccountsExhaustedNotified) {
      notify(M(LOCAL_ENABLED ? 'rec_b2_exhausted_local' : 'rec_b2_exhausted'));
      allAccountsExhaustedNotified = true;
    }
    console.error('[Storage] [B2] Tous les comptes ont atteint leur seuil.');
    return false;
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const { uploadUrl, authorizationToken } = await b2GetUploadUrl(account);
      await b2UploadStream(uploadUrl, authorizationToken, localPath, remoteFileName);
      account.usageBytes = (account.usageBytes || 0) + fileSize;
      return true;
    } catch (e) {
      console.error(`[Storage] [B2] Upload failed (attempt ${attempt}/3, account ${account.index}): ${e.message}`);
      if (attempt < 3) await new Promise(r => setTimeout(r, 5000));
    }
  }
  return false;
}

/**
 * Supprime de B2 tous les fichiers dont le nom commence par `prefix` (tous les comptes configurés).
 * Retourne { deleted, failed, error } — ne lève jamais d'exception. Nécessite les droits listFiles + deleteFiles sur la clé.
 */
export async function deleteB2Prefix(prefix) {
  const out = { deleted: 0, failed: 0, error: null };
  if (!B2_ENABLED || !prefix) return out;
  for (const account of B2_ACCOUNTS) {
    try {
      const { apiUrl, authToken } = await b2Authorize(account);
      const call = async (ep, body) => {
        const res = await fetch(`${apiUrl}/b2api/v2/${ep}`, { method: 'POST', headers: { Authorization: authToken, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (res.status === 401) account.authPromise = null;
        const text = await res.text();
        if (!res.ok) throw new Error(`${ep} HTTP ${res.status} ${text.slice(0, 160)}`);
        return JSON.parse(text);
      };
      let startFileName;
      do {
        const page = await call('b2_list_file_names', { bucketId: account.bucketId, prefix, maxFileCount: 1000, startFileName });
        for (const f of page.files || []) {
          try { await call('b2_delete_file_version', { fileName: f.fileName, fileId: f.fileId }); out.deleted++;
            if (account.usageBytes !== null) account.usageBytes = Math.max(0, account.usageBytes - (f.contentLength || 0)); }
          catch (e) { out.failed++; out.error = e.message; }
        }
        startFileName = page.nextFileName || undefined;
      } while (startFileName);
    } catch (e) { out.failed++; out.error = e.message; console.error(`[Storage] [B2] Suppression « ${prefix} » (compte ${account.index}) : ${e.message}`); }
  }
  return out;
}

export async function b2UsageSummary() {
  if (!B2_ENABLED) return [];
  const out = [];
  for (const a of B2_ACCOUNTS) {
    out.push({ index: a.index, used: await seedAccountUsage(a), threshold: B2_SAFE_THRESHOLD_BYTES });
  }
  return out;
}

// ─── Statut (pour /alertes storage) ───────────────────────────────────────────

export async function getStorageStatus() {
  const sessions = LOCAL_ENABLED ? listLocalSessions() : [];
  const downloads = LOCAL_ENABLED ? listDownloads() : [];
  const recordUsed = sessions.reduce((s, x) => s + x.size, 0);
  const downloadUsed = downloads.reduce((s, x) => s + x.size, 0);
  const ytFiles = LOCAL_ENABLED ? listYoutubeFiles() : [];
  const youtubeUsed = ytFiles.reduce((s, x) => s + x.size, 0);
  return {
    mode: STORAGE_MODE,
    local: {
      enabled: LOCAL_ENABLED,
      dir: VOD_DIR,
      used: LOCAL_ENABLED ? vodDirSizeBytes() : 0,
      recordUsed,
      downloadUsed,
      youtubeUsed,
      youtubeFiles: ytFiles.length,
      recentYoutube: ytFiles.slice(0, 5),
      max: LOCAL_MAX_BYTES,
      free: freeSpaceBytes(),
      minFree: LOCAL_MIN_FREE_BYTES,
      sessions: sessions.length,
      downloads: downloads.length,
      retentionDays: RETENTION_DAYS,
      policy: FULL_POLICY,
      recent: sessions.slice(-5).reverse(),
      recentDownloads: downloads.slice(0, 5),
    },
    b2: {
      enabled: B2_ENABLED,
      accounts: await b2UsageSummary(),
    },
  };
}
