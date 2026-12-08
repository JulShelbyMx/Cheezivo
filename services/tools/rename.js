// services/tools/rename.js — renommage en masse : règles combinables, aperçu fidèle, détection des conflits. Fonctions pures (aucun accès disque) : l'aperçu et l'application utilisent EXACTEMENT le même calcul.
const MAX_ITEMS = 5000;
export class RenameError extends Error { constructor(m) { super(m); this.status = 400; this.user = true; } }
const CASES = ['none', 'lower', 'upper', 'title', 'kebab', 'snake'];
const EXT_MODES = ['keep', 'lower', 'upper', 'set', 'remove'];
const stripAccents = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
const split = (name) => { const i = name.lastIndexOf('.'); return i > 0 && i < name.length - 1 ? [name.slice(0, i), name.slice(i + 1)] : [name, '']; };
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Valide et normalise les règles reçues du navigateur (jamais de confiance). */
export function normalizeRules(raw = {}) {
  const r = raw ?? {}; const str = (v, max, label) => { const s = v == null ? '' : String(v); if (s.length > max) throw new RenameError(`${label} trop long (${max} caractères max).`); return s; };
  const num = r.number && typeof r.number === 'object' ? r.number : {};
  const out = {
    find: str(r.find, 100, 'Motif'), replace: str(r.replace, 100, 'Remplacement'), regex: r.regex === true, caseSensitive: r.caseSensitive !== false,
    clean: r.clean === true, caseMode: CASES.includes(r.caseMode) ? r.caseMode : 'none', prefix: str(r.prefix, 60, 'Préfixe'), suffix: str(r.suffix, 60, 'Suffixe'),
    ext: EXT_MODES.includes(r.ext) ? r.ext : 'keep', extValue: str(r.extValue, 10, 'Extension').replace(/^\./, ''),
    number: { enabled: num.enabled === true, start: Math.trunc(Number(num.start ?? 1)), step: Math.trunc(Number(num.step ?? 1)) || 1, pad: Math.min(8, Math.max(1, Math.trunc(Number(num.pad ?? 3)) || 3)), position: ['suffix', 'prefix', 'replace'].includes(num.position) ? num.position : 'suffix', sep: str(num.sep ?? '_', 5, 'Séparateur') },
  };
  if (!Number.isFinite(out.number.start) || Math.abs(out.number.start) > 1e9) throw new RenameError('Numéro de départ invalide.');
  if (out.ext === 'set' && !/^[A-Za-z0-9]{1,10}$/.test(out.extValue)) throw new RenameError('Extension invalide (lettres et chiffres seulement).');
  if (out.regex && out.find) {
    // Protection contre les expressions « catastrophiques » (retour arrière exponentiel) : quantificateur imbriqué ou référence arrière refusés.
    if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]|\\[1-9]|\(\?<?[=!]/.test(out.find)) throw new RenameError('Expression régulière trop complexe (quantificateurs imbriqués, références arrière et lookahead refusés).');
    try { new RegExp(out.find, out.caseSensitive ? 'g' : 'gi'); } catch (e) { throw new RenameError(`Expression régulière invalide : ${e.message}`); }
  }
  return out;
}

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s_\-.]+)(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
const applyCase = (s, m) => m === 'lower' ? s.toLowerCase() : m === 'upper' ? s.toUpperCase() : m === 'title' ? titleCase(s)
  : m === 'kebab' ? stripAccents(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') : m === 'snake' ? stripAccents(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') : s;
const cleanStem = (s) => stripAccents(s).replace(/[^\w.\-() ]+/g, '').replace(/\s+/g, '_').replace(/_+/g, '_').replace(/^[_.]+|[_.]+$/g, '');

function badName(n) {
  if (!n || !n.trim()) return 'nom vide'; if (n === '.' || n === '..' || n.startsWith('.') || n.endsWith('.czpart')) return 'nom interdit (caché ou réservé)'; if (/[\\/\u0000-\u001f\u007f]/.test(n)) return 'caractère interdit (/ \\ ou contrôle)';
  if (Buffer.byteLength(n) > 240) return 'nom trop long'; if (/^\s|\s$|\.$/.test(n)) return 'espace ou point en bordure'; return null;
}

/**
 * items : [{ name, type: 'file'|'dir' }] dans l'ordre voulu (la numérotation suit cet ordre).
 * existing : noms déjà présents dans le dossier (hors éléments sélectionnés) → conflit si une cible leur est égale.
 * Retourne [{ from, to, changed, error }].
 */
export function planRename(items, rawRules, { existing = [] } = {}) {
  if (!Array.isArray(items) || !items.length) throw new RenameError('Aucun élément sélectionné.'); if (items.length > MAX_ITEMS) throw new RenameError(`Trop d'éléments (${MAX_ITEMS} max).`);
  const R = rawRules && rawRules.__normalized ? rawRules : { ...normalizeRules(rawRules), __normalized: true };
  let re = null; if (R.find) re = R.regex ? new RegExp(R.find, R.caseSensitive ? 'g' : 'gi') : new RegExp(escRe(R.find), R.caseSensitive ? 'g' : 'gi');
  let counter = R.number.start;
  const plan = items.map((it) => {
    const name = String(it.name); const isDir = it.type === 'dir'; let [stem, ext] = isDir ? [name, ''] : split(name);
    if (re) stem = R.regex ? stem.replace(re, R.replace) : stem.replace(re, () => R.replace);
    if (R.clean) stem = cleanStem(stem);
    stem = applyCase(stem, R.caseMode);
    if (R.number.enabled) { const n = String(Math.abs(counter)).padStart(R.number.pad, '0'); const tag = (counter < 0 ? '-' : '') + n; counter += R.number.step; stem = R.number.position === 'prefix' ? `${tag}${R.number.sep}${stem}` : R.number.position === 'replace' ? tag : `${stem}${R.number.sep}${tag}`; }
    stem = `${R.prefix}${stem}${R.suffix}`;
    if (!isDir) { if (R.ext === 'lower') ext = ext.toLowerCase(); else if (R.ext === 'upper') ext = ext.toUpperCase(); else if (R.ext === 'set') ext = R.extValue; else if (R.ext === 'remove') ext = ''; }
    const to = ext ? `${stem}.${ext}` : stem; return { from: name, to, changed: to !== name, error: badName(to) };
  });
  const seen = new Map(); const taken = new Set(existing.map(s => String(s).toLowerCase()));
  for (const p of plan) { const k = p.to.toLowerCase(); if (!p.error && seen.has(k)) { p.error = 'doublon : même nom que ' + seen.get(k); } else if (!p.error) seen.set(k, p.from); if (!p.error && p.changed && taken.has(k)) p.error = 'un autre fichier porte déjà ce nom'; }
  return plan;
}
