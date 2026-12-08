// services/tools/archive-tools.js — gestionnaire d'archives type 7-Zip : créer (ZIP, 7Z, TAR…), extraire, lister, modifier, convertir,
// chiffrer (7Z AES-256 + noms chiffrés, ZIP AES-256 ou classique), volumes. Tout passe par 7-Zip / tar en liste d'arguments (jamais de shell).
// Les mots de passe ne sont écrits NULLE PART (ni disque, ni journaux, ni historique) : ils vivent en mémoire le temps de la tâche.
import fs from 'node:fs';
import path from 'node:path';
import { have } from './exec.js';
import { ToolError, fail, sel, num, txt, outPath, uniq } from './registry.js';
import { safeName, dirSize, rmrf } from '../common/safe.js';

const GB = 1024 ** 3;
const MAX_EXTRACT = () => parseFloat(process.env.TOOLS_MAX_EXTRACT_GB ?? '20') * GB;
const MAX_FILES = 50000;
export const ARCH_EXT = ['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'txz', 'tbz2', '001'];
const TAR_RE = /\.(tar|tgz|tar\.gz|tar\.bz2|tbz2?|tar\.xz|txz)$/i;
export const isTar = (name) => TAR_RE.test(name);
export const isLaterVolume = (name) => { const m = /\.(?:7z|zip|rar)?\.?(\d{3})$/i.exec(name); if (m && /\.(7z|zip|rar|tar|bin|iso|dat)\.\d{3}$/i.test(name)) return Number(m[1]) > 1; return /\.part0*([2-9]|[1-9]\d+)\.rar$/i.test(name); };
const secretsOf = (opts) => [opts?.password, opts?.newPassword].filter(v => typeof v === 'string' && v.length >= 1);
const scrub = (text, secrets) => { let t = String(text ?? ''); for (const s of secrets) t = t.split(s).join('***'); return t; };

/** Exécute 7-Zip. Messages d'erreur clairs ; le mot de passe n'apparaît jamais dans un message. */
async function sz(ctx, cmd, switches, rest, { password, label, cwd, okCodes = [1] } = {}) {
  if (!have('7z')) fail('7-Zip n\'est pas installé sur le serveur (apt install p7zip-full).');
  const args = [cmd, '-bd', '-y', ...switches, ...(password ? [`-p${password}`] : []), ...rest];
  const r = await ctx.exec('7z', args, { cwd, maxOut: 8_000_000, timeoutMs: 6 * 3600_000 });
  if (r.cancelled) fail('Annulé.'); if (r.timedOut) fail(`${label} : trop long, arrêté.`);
  if (r.code !== 0 && !okCodes.includes(r.code)) {
    const t = `${r.stderr}\n${r.stdout}`; const sec = password ? [password] : [];
    if (/wrong password|can not open encrypted archive|data error in encrypted/i.test(t)) fail(password ? 'Mot de passe incorrect.' : 'Cette archive est protégée : indique le mot de passe.');
    if (/is not supported archive|can not open the file as archive|headers error|unexpected end of archive/i.test(t)) fail('Archive illisible, incomplète ou corrompue (pour des volumes : tous les morceaux sont-ils présents ?).');
    if (/no space left|disk full/i.test(t)) fail('Plus assez de place sur le disque du serveur.');
    fail(`${label} a échoué : ${scrub(t.trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 200), sec)}`);
  }
  return r;
}

// ── Contenu d'une archive (sans extraire) ──
export async function listEntries(exec, file, name, { password } = {}) {
  if (isTar(name)) {
    const r = await exec('tar', ['-tvf', file], { maxOut: 8_000_000, timeoutMs: 120_000 }); if (r.code !== 0) throw new ToolError('Archive illisible ou corrompue.');
    const entries = []; for (const row of r.stdout.split('\n')) { const m = /^(\S)\S*\s+\S+\s+(\d+)\s+\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+(.*)$/.exec(row); if (m) entries.push({ path: m[3].replace(/ -> .*$/, ''), size: Number(m[2]), folder: m[1] === 'd', encrypted: false, link: m[1] === 'l' || m[1] === 'h' }); }
    return { entries, encrypted: false };
  }
  if (!have('7z')) throw new ToolError('7-Zip n\'est pas installé sur le serveur (apt install p7zip-full).');
  const r = await exec('7z', ['l', '-slt', '-ba', '-bd', ...(password ? [`-p${password}`] : [`-p`]), file], { maxOut: 12_000_000, timeoutMs: 120_000 });
  const t = `${r.stderr}\n${r.stdout}`;
  if (r.code !== 0 && /wrong password|can not open encrypted archive|data error in encrypted/i.test(t)) { const e = new ToolError(password ? 'Mot de passe incorrect.' : 'Cette archive est protégée : indique le mot de passe.'); e.needsPassword = true; throw e; }
  if (r.code !== 0 && !/\nPath = /.test(`\n${r.stdout}`)) throw new ToolError('Archive illisible, incomplète ou corrompue.');
  const entries = []; let encrypted = false;
  for (const blk of r.stdout.split(/\r?\n\r?\n/)) { if (!/^Path = /m.test(blk)) continue; const g = (k) => new RegExp(`^${k} = (.*)$`, 'm').exec(blk)?.[1];
    const enc = g('Encrypted') === '+'; encrypted ||= enc; entries.push({ path: g('Path') ?? '', size: Number(g('Size') ?? 0), packed: Number(g('Packed Size') ?? 0), folder: g('Folder') === '+' || /^D/.test(g('Attributes') ?? ''), encrypted: enc, link: /^l|\bSymLink\b/i.test(g('Attributes') ?? '') }); }
  return { entries, encrypted };
}
const summarize = (info) => ({ files: info.entries.filter(e => !e.folder).length, bytes: info.entries.reduce((s, e) => s + (e.folder ? 0 : e.size), 0), names: info.entries.map(e => e.path) });

/** Extrait en sécurité dans `dest` : limites (taille, nombre), chemins dangereux, liens, bombes. Retourne { files, bytes }. */
export async function extractTo(ctx, f, dest, { password, only } = {}) {
  let info; try { info = await listEntries(ctx.exec, f.path, f.name, { password }); } catch (e) { throw e instanceof ToolError ? e : new ToolError('Archive illisible.'); }
  const sum = summarize(info);
  if (sum.files > MAX_FILES) fail(`Archive trop volumineuse en nombre de fichiers (${sum.files}, maximum ${MAX_FILES}).`);
  if (sum.bytes > MAX_EXTRACT()) fail(`Contenu décompressé trop gros (${Math.round(sum.bytes / GB * 10) / 10} Go, maximum ${Math.round(MAX_EXTRACT() / GB)} Go) : protection contre les « bombes » ZIP.`);
  if (sum.names.some(n => n.replace(/\\/g, '/').split('/').includes('..') || /^([a-z]:)?[\\/]/i.test(n))) fail('Archive refusée : elle contient des chemins dangereux (« .. » ou absolus).');
  const need = sum.bytes + 64 * 1024 * 1024; if (ctx.diskFree && ctx.diskFree() < need) fail(`Pas assez de place sur le serveur pour extraire (${Math.ceil(need / 1048576)} Mo nécessaires).`);
  fs.mkdirSync(dest, { recursive: true });
  const watch = setInterval(() => { if (dirSize(dest) > MAX_EXTRACT() + 1048576) ctx.abort(); }, 3000);
  try {
    if (isTar(f.name)) await must2(ctx, 'tar', ['-xf', f.path, '-C', dest, '--no-same-owner', '--no-same-permissions', '--no-overwrite-dir'], 'L\'extraction');
    else {
      let rest = [f.path]; const sw = [`-o${dest}`];
      if (only?.length) { const lf = path.join(ctx.workDir, `only-${Date.now()}.txt`); fs.writeFileSync(lf, only.join('\n') + '\n'); sw.push('-spd', '-scsUTF-8', `-i@${lf}`); }
      await sz(ctx, 'x', sw, rest, { password, label: 'L\'extraction', cwd: ctx.workDir });
    }
  } finally { clearInterval(watch); }
  const real = fs.realpathSync(dest); let n = 0;
  const walk = (d) => { for (const ent of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, ent.name); n++; if (ent.isSymbolicLink() || !(ent.isDirectory() || ent.isFile())) { fs.rmSync(p, { force: true, recursive: true }); continue; } if (ent.isDirectory()) { fs.chmodSync(p, 0o755); walk(p); } else fs.chmodSync(p, 0o644); } };
  walk(real); return { files: n, bytes: dirSize(dest) };
}
async function must2(ctx, cmd, args, label, o = {}) { const r = await ctx.exec(cmd, args, o); if (r.cancelled) fail('Annulé.'); if (r.timedOut) fail(`${label} : trop long, arrêté.`); if (r.code !== 0) fail(`${label} a échoué : ${String(r.stderr).trim().split('\n').slice(-1)[0].slice(0, 160)}`); return r; }

const LEVELS = { store: 0, fast: 1, normal: 5, max: 7, ultra: 9 };
export const FORMATS = ['zip', '7z', 'tar', 'tar.gz', 'tar.xz', 'tar.bz2'];

/** Crée l'archive `name.<ext>` dans outDir à partir du dossier `srcDir`. Retourne les noms des fichiers créés (plusieurs si volumes). */
export async function packFrom(ctx, srcDir, name, { format = 'zip', level = 'normal', password = '', encryptNames = false, zipMode = 'aes256', volumeMB = 0 } = {}) {
  const base = safeName(name || 'archive', 'archive', 80); const out = path.join(ctx.outDir, `${base}.${format}`); const before = new Set(fs.readdirSync(ctx.outDir));
  const isTarFmt = format.startsWith('tar');
  if (isTarFmt && password) fail('Le format TAR ne sait pas chiffrer : choisis 7Z ou ZIP pour un mot de passe.');
  if (encryptNames && format !== '7z') fail('Seul le format 7Z peut chiffrer aussi les noms de fichiers (ZIP ne le permet pas).');
  if (isTarFmt && volumeMB) fail('Les volumes sont disponibles pour ZIP et 7Z.');
  if (fs.existsSync(out)) fail(`« ${path.basename(out)} » existe déjà.`);
  if (isTarFmt) {
    const flag = { tar: '', 'tar.gz': 'z', 'tar.xz': 'J', 'tar.bz2': 'j' }[format]; const lv = level === 'store' ? 1 : level === 'fast' ? 1 : level === 'normal' ? 6 : 9;
    await must2(ctx, 'tar', [`-c${flag}f`, out, '-C', srcDir, '.'], 'La création de l\'archive', { env: { GZIP: `-${lv}`, XZ_OPT: `-T1 -${Math.min(lv, 9)}`, BZIP2: `-${lv}` } });
  } else {
    if (!have('7z')) { if (format === 'zip' && !password && !volumeMB && have('zip')) { await must2(ctx, 'zip', ['-q', '-r', `-${Math.min(9, LEVELS[level] ?? 5)}`, out, '.'], 'La création du ZIP', { cwd: srcDir }); return [path.basename(out)]; } fail('Cette option nécessite 7-Zip sur le serveur (apt install p7zip-full).'); }
    const sw = [`-t${format}`, `-mx=${LEVELS[level] ?? 5}`, '-mmt=1'];
    if (password) { if (format === '7z') { if (encryptNames) sw.push('-mhe=on'); } else sw.push(`-mem=${zipMode === 'legacy' ? 'ZipCrypto' : 'AES256'}`); }
    if (volumeMB) sw.push(`-v${Math.max(1, Math.floor(volumeMB))}m`);
    await sz(ctx, 'a', sw, [out, '.'], { password, label: 'La création de l\'archive', cwd: srcDir });
  }
  const made = fs.readdirSync(ctx.outDir).filter(n => !before.has(n)); if (!made.length) fail('Aucune archive créée.'); return made;
}

/** Copie des entrées dans un dossier de travail en conservant l'arborescence (f.rel). */
function stage(ctx, dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const f of files) { const rel = (f.rel || f.name).split('/').map(s => safeName(s)).join('/'); let t = path.join(dir, rel); fs.mkdirSync(path.dirname(t), { recursive: true }); if (fs.existsSync(t)) t = path.join(path.dirname(t), uniq(path.dirname(t), path.basename(t))); try { fs.linkSync(f.path, t); } catch { fs.copyFileSync(f.path, t); } }
}

const levelOpt = sel('level', 'Compression', [{ value: 'normal', label: 'Normale' }, { value: 'fast', label: 'Rapide' }, { value: 'max', label: 'Maximale' }, { value: 'ultra', label: 'Ultra (lent, 7Z surtout)' }, { value: 'store', label: 'Aucune (stockage)' }], 'normal');
const pwOpt = (key = 'password', label = 'Mot de passe (facultatif)') => ({ key, label, type: 'password', secret: true, maxLength: 128, default: '' });
const nameOpt = txt('name', 'Nom de l\'archive', { default: 'archive', pattern: /^[\w .()\-]{1,80}$/ });

export const archiveTools = [
  { id: 'archive-create', cat: 'archives', icon: '🗃️', name: 'Créer une archive', desc: 'ZIP, 7Z, TAR, TAR.GZ/XZ/BZ2 · mot de passe · volumes · plusieurs dossiers.', accepts: ['*'], min: 1, max: 5000, needs: [], expand: 2.2,
    options: [sel('format', 'Format', FORMATS.map(f => ({ value: f, label: { zip: 'ZIP', '7z': '7Z', tar: 'TAR', 'tar.gz': 'TAR.GZ', 'tar.xz': 'TAR.XZ', 'tar.bz2': 'TAR.BZ2' }[f] })), 'zip'), nameOpt, levelOpt, pwOpt(),
      sel('zipMode', 'ZIP protégé : type de chiffrement', [{ value: 'aes256', label: 'AES-256 (sûr — Windows Explorer ne l\'ouvre pas, 7-Zip/WinRAR/Keka oui)' }, { value: 'legacy', label: 'Classique ZipCrypto (ouvre partout, mais FAIBLE)' }], 'aes256'),
      { key: 'encryptNames', label: 'Chiffrer aussi les noms des fichiers (7Z uniquement)', type: 'bool', default: false }, num('volumeMB', 'Découper en volumes de … Mo (0 = non)', 0, 100000, 0)],
    async run(ctx) {
      const src = path.join(ctx.workDir, 'src'); stage(ctx, src, ctx.inputs); ctx.report(`Création de l'archive (${ctx.inputs.length} fichier(s))…`);
      const made = await packFrom(ctx, src, ctx.opts.name, ctx.opts); const size = made.reduce((s, n) => s + fs.statSync(path.join(ctx.outDir, n)).size, 0); const inSize = ctx.inputs.reduce((s, f) => s + f.size, 0);
      ctx.item({ name: made[0], status: 'ok', inSize, outSize: size, note: ctx.opts.password ? (ctx.opts.format === '7z' ? 'AES-256' : ctx.opts.zipMode === 'legacy' ? 'ZipCrypto (faible)' : 'AES-256') : '' });
      ctx.report(`${made.length > 1 ? `${made.length} volumes` : made[0]} : ${inSize} → ${size} octets`);
    } },
  { id: 'archive-unpack', cat: 'archives', icon: '📂', name: 'Extraire des archives', desc: 'ZIP, 7Z, RAR, TAR… (plusieurs à la fois, mot de passe, volumes .001). Protégé contre les bombes ZIP.', accepts: ARCH_EXT, min: 1, max: 200, needs: [], expand: 3,
    options: [pwOpt('password', 'Mot de passe (si l\'archive est protégée)'), { key: 'only', label: 'Extraire seulement ces chemins (un par ligne, vide = tout)', type: 'text', maxLength: 4000, multiline: true, default: '' }],
    async run(ctx) {
      const only = ctx.opts.only.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 500);
      for (const f of ctx.inputs) {
        if (isLaterVolume(f.name)) { ctx.item({ name: f.name, status: 'skipped', note: 'volume suivant : utilisé automatiquement avec le premier' }); continue; }
        ctx.report(`Extraction de ${f.name}…`);
        try { const r = await extractTo(ctx, f, path.join(ctx.outDir, uniq(ctx.outDir, f.base.replace(/\.(tar|7z|zip)$/i, ''))), { password: ctx.opts.password, only }); ctx.item({ name: f.name, status: 'ok', inSize: f.size, outSize: r.bytes, note: `${r.files} élément(s)` }); }
        catch (e) { if (!(e instanceof ToolError)) throw e; ctx.item({ name: f.name, status: 'failed', note: e.message }); if (ctx.signal.aborted) throw e; }
      }
    } },
  { id: 'archive-edit', cat: 'archives', icon: '✏️', name: 'Modifier une archive', desc: 'Ajoute des fichiers (le 1er fichier envoyé est l\'archive, les suivants sont ajoutés) et/ou retire des chemins.', accepts: ['*'], min: 1, max: 600, needs: [], expand: 3.5,
    options: [pwOpt('password', 'Mot de passe de l\'archive (si protégée)'), { key: 'remove', label: 'Chemins à retirer (un par ligne)', type: 'text', maxLength: 4000, multiline: true, default: '' }],
    async run(ctx) {
      const [arc, ...add] = ctx.inputs; const remove = ctx.opts.remove.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 500);
      if (!add.length && !remove.length) fail('Indique au moins un fichier à ajouter ou un chemin à retirer.');
      const ext = isTar(arc.name) ? 'tar' : (arc.format === 'zip' ? 'zip' : arc.format === '7z' ? '7z' : fail('Format non modifiable (ZIP, 7Z et TAR seulement).'));
      if (ext === 'tar') {                          // TAR : on extrait, on modifie, on recompresse dans le même format
        const tree = path.join(ctx.workDir, 'tree'); await extractTo(ctx, arc, tree); for (const r of remove) { const t = path.resolve(tree, r); if (t.startsWith(tree + path.sep)) rmrf(t); }
        stage(ctx, tree, add); const fmt = /\.xz$|txz$/i.test(arc.name) ? 'tar.xz' : /bz2?$|tbz/i.test(arc.name) ? 'tar.bz2' : /gz$|tgz$/i.test(arc.name) ? 'tar.gz' : 'tar'; const made = await packFrom(ctx, tree, `${arc.base.replace(/\.tar$/i, '')}_modifie`, { format: fmt, level: 'normal' }); ctx.item({ name: made[0], status: 'ok', inSize: arc.size, outSize: fs.statSync(path.join(ctx.outDir, made[0])).size }); return;
      }
      const work = path.join(ctx.workDir, `edit.${ext}`); fs.copyFileSync(arc.path, work);                     // l'original n'est jamais touché
      if (remove.length) { const lf = path.join(ctx.workDir, 'rm.txt'); fs.writeFileSync(lf, remove.join('\n') + '\n'); await sz(ctx, 'd', ['-spd', '-scsUTF-8', `-i@${lf}`.replace('-i@', '-i@')], [work], { password: ctx.opts.password, label: 'Le retrait', cwd: ctx.workDir }).catch(async (e) => { throw e; }); }
      if (add.length) { const src = path.join(ctx.workDir, 'add'); stage(ctx, src, add); await sz(ctx, 'a', [`-t${ext}`, ...(ext === 'zip' ? [] : [])], [work, '.'], { password: ctx.opts.password, label: 'L\'ajout', cwd: src }); }
      const final = path.join(ctx.outDir, `${arc.base}_modifie.${ext}`); fs.renameSync(work, final); ctx.item({ name: path.basename(final), status: 'ok', inSize: arc.size, outSize: fs.statSync(final).size, note: `${add.length} ajouté(s), ${remove.length} retiré(s)` });
    } },
  { id: 'archive-repack', cat: 'archives', icon: '♻️', name: 'Convertir une archive', desc: 'ZIP ⇄ 7Z ⇄ TAR.GZ/XZ/BZ2 (avec mot de passe en entrée et/ou en sortie).', accepts: ARCH_EXT, min: 1, max: 50, needs: [], expand: 4,
    options: [sel('target', 'Convertir en', FORMATS.map(f => ({ value: f, label: f.toUpperCase() })), '7z'), pwOpt('password', 'Mot de passe de l\'archive source (si protégée)'), pwOpt('newPassword', 'Mot de passe de la nouvelle archive (facultatif)'), levelOpt, { key: 'encryptNames', label: 'Chiffrer aussi les noms (7Z)', type: 'bool', default: false }],
    async run(ctx) {
      for (const f of ctx.inputs) {
        if (isLaterVolume(f.name)) { ctx.item({ name: f.name, status: 'skipped', note: 'volume suivant' }); continue; }
        ctx.report(`Conversion de ${f.name}…`); const tree = path.join(ctx.workDir, `t_${f.id ?? f.name}`);
        try { await extractTo(ctx, f, tree, { password: ctx.opts.password }); const made = await packFrom(ctx, tree, f.base.replace(/\.(tar|7z|zip|001)$/gi, ''), { format: ctx.opts.target, level: ctx.opts.level, password: ctx.opts.newPassword, encryptNames: ctx.opts.encryptNames }); ctx.item({ name: made[0], status: 'ok', inSize: f.size, outSize: fs.statSync(path.join(ctx.outDir, made[0])).size }); }
        catch (e) { if (!(e instanceof ToolError)) throw e; ctx.item({ name: f.name, status: 'failed', note: e.message }); if (ctx.signal.aborted) throw e; } finally { rmrf(tree); }
      }
    } },
  { id: 'archive-list', cat: 'archives', icon: '🔍', name: 'Contenu d\'une archive', desc: 'Liste les fichiers sans rien extraire.', accepts: ARCH_EXT, min: 1, max: 20, needs: [], expand: 0.2, options: [pwOpt('password', 'Mot de passe (si protégée)')],
    async run(ctx) { for (const f of ctx.inputs) { const i = await listEntries(ctx.exec, f.path, f.name, { password: ctx.opts.password }); const s = summarize(i); fs.writeFileSync(outPath(ctx, `${f.base}_contenu.txt`), `${f.name}\n${s.files} fichier(s), ${s.bytes} octets décompressés\n\n${i.entries.map(e => `${e.folder ? '[dossier] ' : ''}${e.path}\t${e.size}`).join('\n')}\n`); ctx.item({ name: f.name, status: 'ok', inSize: f.size, note: `${s.files} fichier(s)` }); } } },
];
