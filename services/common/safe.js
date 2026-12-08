// services/common/safe.js — chemins sûrs, noms de fichiers, tailles. Aucune dépendance.
import fs from 'node:fs';
import path from 'node:path';

/** Octets lisibles (Go / Mo / Ko). */
export function humanBytes(n) {
  n = Number(n) || 0; const u = ['o', 'Ko', 'Mo', 'Go', 'To']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(n >= 10 ? 1 : 2)} ${u[i]}`;
}

/** Nom de fichier sûr (pas de chemin, pas de caractères de contrôle, pas de nom caché/réservé). */
export function safeName(name, fallback = 'file', max = 150) {
  let s = String(name ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!s) s = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = `_${s}`;
  if ([...s].length > max) { const ext = path.extname(s); s = [...s.slice(0, s.length - ext.length)].slice(0, max - ext.length).join('') + ext; }
  return s;
}

/**
 * Résout `rel` à l'INTÉRIEUR de `root`. Refuse : chemin absolu, "..", octet nul, lien symbolique qui sort de la racine.
 * Retourne le chemin absolu (qui peut ne pas exister encore) ou null.
 */
export function resolveInside(root, rel) {
  if (typeof rel !== 'string' || rel.includes('\0') || rel.length > 1024) return null;
  const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (clean.split('/').some(seg => seg === '..')) return null;
  const rootReal = fs.realpathSync(root);
  const abs = path.resolve(rootReal, clean);
  if (abs !== rootReal && !abs.startsWith(rootReal + path.sep)) return null;
  // on remonte jusqu'au premier élément existant et on vérifie son vrai chemin (liens symboliques)
  let probe = abs;
  while (!fs.existsSync(probe)) { const up = path.dirname(probe); if (up === probe) return null; probe = up; }
  let real; try { real = fs.realpathSync(probe); } catch { return null; }
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return null;
  return abs;
}

/** Taille récursive d'un dossier (ne suit pas les liens symboliques). */
export function dirSize(dir) {
  let total = 0;
  let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try { if (e.isSymbolicLink()) continue; total += e.isDirectory() ? dirSize(p) : fs.statSync(p).size; } catch { /* disparu */ }
  }
  return total;
}

/** Espace disque du volume contenant `dir` : { total, free } en octets. */
export function diskSpace(dir) {
  try { const s = fs.statfsSync(dir); return { total: Number(s.blocks) * Number(s.bsize), free: Number(s.bavail) * Number(s.bsize) }; }
  catch { return { total: 0, free: 0 }; }
}

export const rmrf = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* tant pis */ } };
export const sleep = (ms) => new Promise(r => setTimeout(r, ms));
