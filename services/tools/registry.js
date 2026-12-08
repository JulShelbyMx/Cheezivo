// services/tools/registry.js — les outils (PDF, images, archives, documents, médias). Chaque outil = description + fonction run(ctx).
// Aucun appel shell : tout passe par des listes d'arguments. Les options sont validées côté serveur (validateOptions).
import fs from 'node:fs';
import path from 'node:path';
import { run, have } from './exec.js';
import { safeName, rmrf, dirSize } from '../common/safe.js';
import { buildArgs, runYtDlp, VIDEO_FORMATS, AUDIO_FORMATS, IMAGE_FORMATS, QUALITIES, detectPlatform } from '../common/media.js';
import { assertPublicUrl } from '../common/net.js';
import { loadCookies, cookieCopy, remapCookieError } from '../common/cookies.js';
import { fetchYoutubeThumbnails } from '../common/thumbnails.js';

const GB = 1024 ** 3;
export class ToolError extends Error { constructor(msg) { super(msg); this.user = true; } }
export const fail = (m) => { throw new ToolError(m); };

const IMG_IN = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif', 'heic', 'heif'];
const VID_IN = ['mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v', 'flv', 'wmv', 'ts', '3gp', 'mpg', 'mpeg'];
const AUD_IN = ['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus', 'wma'];
const OFFICE_IN = ['doc', 'docx', 'odt', 'rtf', 'txt', 'html', 'htm', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp'];
const ARCHIVE_IN = ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'txz', '7z', 'rar'];
const IM_CODER = { jpg: 'JPEG', jpeg: 'JPEG', png: 'PNG', webp: 'WEBP', gif: 'GIF', bmp: 'BMP', tif: 'TIFF', tiff: 'TIFF', avif: 'AVIF', heic: 'HEIC', heif: 'HEIC' };
export const IM_LIMITS = ['-limit', 'memory', '1GiB', '-limit', 'map', '2GiB', '-limit', 'disk', '8GiB', '-limit', 'time', '600', '-limit', 'thread', '2'];
export const sel = (key, label, choices, def) => ({ key, label, type: 'select', choices: choices.map(c => (typeof c === 'string' ? { value: c, label: c } : c)), default: def ?? (typeof choices[0] === 'string' ? choices[0] : choices[0].value) });
export const num = (key, label, min, max, def, extra = {}) => ({ key, label, type: 'number', min, max, default: def, ...extra });
export const txt = (key, label, o = {}) => ({ key, label, type: 'text', maxLength: 120, default: '', ...o });
const RANGE_RE = /^[0-9z, \-]{1,200}$/i;
const TIME_RE = /^(\d{1,2}:)?(\d{1,2}:)?\d{1,5}(\.\d{1,3})?$/;

export function validateOptions(schema = [], raw = {}) {
  const out = {};
  for (const o of schema) {
    let v = raw?.[o.key]; if (v === undefined || v === null || v === '') v = o.default;
    if (o.type === 'select') { if (!o.choices.some(c => c.value === String(v))) throw new ToolError(`Option « ${o.label} » invalide.`); v = String(v); }
    else if (o.type === 'number') { v = Number(v); if (!Number.isFinite(v)) throw new ToolError(`Option « ${o.label} » : nombre attendu.`); v = Math.min(o.max, Math.max(o.min, v)); }
    else if (o.type === 'bool') v = v === true || v === 'true' || v === '1' || v === 1;
    else if (o.type === 'password' || o.type === 'text') {
      v = String(v ?? ''); if (v.length > (o.maxLength ?? 120)) throw new ToolError(`Option « ${o.label} » trop longue.`);
      if ((o.multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/ : /[\u0000-\u001f]/).test(v)) throw new ToolError(`Option « ${o.label} » : caractères interdits.`);
      if (o.pattern && v !== '' && !o.pattern.test(v)) throw new ToolError(`Option « ${o.label} » : format invalide.`);
    }
    out[o.key] = v;
  }
  return out;
}

const baseOf = (f) => f.base;
export const outPath = (ctx, name) => path.join(ctx.outDir, safeName(name));
export const uniq = (dir, name) => { let n = safeName(name); let i = 1; const ext = path.extname(n); const b = n.slice(0, n.length - ext.length); while (fs.existsSync(path.join(dir, n))) n = `${b} (${i++})${ext}`; return n; };
export async function must(ctx, cmd, args, label, o = {}) {
  const r = await ctx.exec(cmd, args, o);
  if (r.cancelled) throw new ToolError('Annulé.');
  if (r.timedOut) throw new ToolError(`${label} : trop long, arrêté.`);
  if (r.code !== 0 && !(o.okCodes ?? []).includes(r.code)) { const tail = String(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 220); throw new ToolError(`${label} a échoué${tail ? ` : ${tail}` : '.'}`); }
  return r;
}
export const sizeOf = (p) => { try { return fs.statSync(p).size; } catch { return 0; } };
const pdfPages = async (ctx, file) => { const r = await ctx.exec('qpdf', ['--show-npages', file]); const n = parseInt(r.stdout, 10); if (r.code !== 0 || !n) { if (/password/i.test(r.stderr)) fail('Ce PDF est protégé par un mot de passe : utilise d\'abord « Déverrouiller un PDF ».'); fail('Fichier PDF illisible ou corrompu.'); } return n; };
const hasPdfMagic = (file) => { try { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(1024); const n = fs.readSync(fd, b, 0, 1024, 0); fs.closeSync(fd); return b.subarray(0, n).includes('%PDF-'); } catch { return false; } };
function checkPdfs(ctx) { for (const f of ctx.inputs) if (!hasPdfMagic(f.path)) fail(`« ${f.name} » n'est pas un vrai PDF.`); }

/** Prépare une image pour ImageMagick : format imposé par l'extension (pas de détection « magique » dangereuse). */
const imIn = (f) => `${IM_CODER[f.ext] ?? fail(`Format image non pris en charge : .${f.ext}`)}:${f.path}${f.ext === 'gif' ? '[0]' : ''}`;
const imIn1 = (f) => `${IM_CODER[f.ext]}:${f.path}[0]`;

// ═════════════════════════════════ PDF ═════════════════════════════════════
const pdf = [
  { id: 'pdf-merge', cat: 'pdf', icon: '🧩', name: 'Fusionner des PDF', desc: 'Assemble plusieurs PDF en un seul (dans l\'ordre choisi).', accepts: ['pdf'], min: 2, max: 100, needs: ['qpdf'], options: [],
    async run(ctx) { checkPdfs(ctx); const out = outPath(ctx, 'fusion.pdf'); await must(ctx, 'qpdf', ['--empty', '--pages', ...ctx.inputs.map(f => f.path), '--', out], 'La fusion'); ctx.report('Fusion terminée'); } },
  { id: 'pdf-split', cat: 'pdf', icon: '✂️', name: 'Diviser / extraire des pages', desc: 'Extrait des pages, découpe par plages, par page ou tous les N pages.', accepts: ['pdf'], min: 1, max: 1, needs: ['qpdf'],
    options: [sel('mode', 'Mode', [{ value: 'extract', label: 'Extraire des pages dans un seul PDF' }, { value: 'ranges', label: 'Un PDF par plage (ex. 1-3,4-6)' }, { value: 'each', label: 'Une page = un PDF' }, { value: 'every', label: 'Un PDF tous les N pages' }]),
      txt('ranges', 'Pages / plages (ex. 1-3,5,8-z)', { pattern: RANGE_RE, default: '1' }), num('every', 'N pages par fichier', 1, 1000, 5)],
    async run(ctx) {
      checkPdfs(ctx); const f = ctx.inputs[0]; const n = await pdfPages(ctx, f.path); const { mode, ranges, every } = ctx.opts; const b = f.base;
      if (mode === 'extract') await must(ctx, 'qpdf', [f.path, '--pages', '.', ranges.replace(/\s+/g, ''), '--', outPath(ctx, `${b}_extrait.pdf`)], 'L\'extraction');
      else if (mode === 'ranges') { const parts = ranges.replace(/\s+/g, '').split(',').filter(Boolean).slice(0, 200); if (!parts.length) fail('Indique au moins une plage.'); for (const [i, r] of parts.entries()) await must(ctx, 'qpdf', [f.path, '--pages', '.', r, '--', outPath(ctx, `${b}_${String(i + 1).padStart(2, '0')}_pages-${r.replace(/[^0-9z-]/gi, '')}.pdf`)], `La plage ${r}`); }
      else { const per = mode === 'each' ? 1 : every; if (Math.ceil(n / per) > 2000) fail('Trop de fichiers à produire (maximum 2000).'); await must(ctx, 'qpdf', [`--split-pages=${per}`, f.path, outPath(ctx, `${b}.pdf`)], 'La découpe'); }
      ctx.report(`${n} pages traitées`);
    } },
  { id: 'pdf-rotate', cat: 'pdf', icon: '🔄', name: 'Pivoter un PDF', desc: 'Fait pivoter toutes les pages (ou certaines).', accepts: ['pdf'], min: 1, max: 50, needs: ['qpdf'],
    options: [sel('angle', 'Rotation', [{ value: '90', label: '90° vers la droite' }, { value: '180', label: '180°' }, { value: '270', label: '90° vers la gauche' }]), txt('pages', 'Pages (vide = toutes ; ex. 1-3,5)', { pattern: RANGE_RE, default: '' })],
    async run(ctx) { checkPdfs(ctx); for (const f of ctx.inputs) await must(ctx, 'qpdf', [f.path, `--rotate=+${ctx.opts.angle}:${(ctx.opts.pages || '1-z').replace(/\s+/g, '')}`, '--', outPath(ctx, `${f.base}_pivote.pdf`)], `La rotation de ${f.name}`); ctx.report('Rotation terminée'); } },
  { id: 'pdf-compress', cat: 'pdf', icon: '🗜️', name: 'Compresser un PDF', desc: 'Réduit la taille (images, polices, structure).', accepts: ['pdf'], min: 1, max: 50, needs: ['qpdf'],
    options: [sel('level', 'Niveau', [{ value: 'medium', label: 'Équilibré (recommandé)' }, { value: 'low', label: 'Qualité maximale (compression légère)' }, { value: 'high', label: 'Compression maximale (qualité écran)' }])],
    async run(ctx) {
      checkPdfs(ctx); const gs = have('gs'); const preset = { low: '/printer', medium: '/ebook', high: '/screen' }[ctx.opts.level]; const lines = [];
      for (const f of ctx.inputs) {
        const out = outPath(ctx, `${f.base}_compresse.pdf`);
        if (gs) await must(ctx, 'gs', ['-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.5', `-dPDFSETTINGS=${preset}`, '-dNOPAUSE', '-dQUIET', '-dBATCH', '-dSAFER', `-sOutputFile=${out}`, f.path], 'La compression', { timeoutMs: 20 * 60_000 });
        else await must(ctx, 'qpdf', ['--object-streams=generate', '--recompress-flate', '--compression-level=9', '--optimize-images', f.path, out], 'La compression', { okCodes: [3] });
        const a = f.size, b = sizeOf(out);
        if (!b || b >= a) { fs.copyFileSync(f.path, out); lines.push(`${f.name} : déjà optimisé (${a} octets), conservé tel quel`); } else lines.push(`${f.name} : ${a} → ${b} octets (−${Math.round((1 - b / a) * 100)} %)`);
      }
      ctx.report(lines.join(' · ') + (gs ? '' : ' — moteur léger (installe ghostscript sur le serveur pour compresser les images)'));
    } },
  { id: 'pdf-to-images', cat: 'pdf', icon: '🖼️', name: 'PDF vers images', desc: 'Convertit chaque page en image PNG ou JPG.', accepts: ['pdf'], min: 1, max: 1, needs: ['pdftoppm', 'qpdf'],
    options: [sel('format', 'Format', ['png', 'jpg']), num('dpi', 'Résolution (dpi)', 50, 300, 150), num('first', 'Première page', 1, 100000, 1), num('last', 'Dernière page (0 = jusqu\'à la fin)', 0, 100000, 0)],
    async run(ctx) {
      checkPdfs(ctx); const f = ctx.inputs[0]; const n = await pdfPages(ctx, f.path); const first = Math.min(ctx.opts.first, n); const last = ctx.opts.last ? Math.min(ctx.opts.last, n) : n;
      if (last < first) fail('Plage de pages invalide.'); if (last - first + 1 > 500) fail('Maximum 500 pages à la fois : utilise la plage de pages.');
      await must(ctx, 'pdftoppm', [ctx.opts.format === 'jpg' ? '-jpeg' : '-png', '-r', String(ctx.opts.dpi), '-f', String(first), '-l', String(last), f.path, path.join(ctx.outDir, f.base)], 'La conversion', { timeoutMs: 30 * 60_000 }); ctx.report(`${last - first + 1} page(s) convertie(s)`);
    } },
  { id: 'images-to-pdf', cat: 'pdf', icon: '📄', name: 'Images vers PDF', desc: 'JPG, PNG, WebP… assemblés en un PDF (dans l\'ordre choisi).', accepts: IMG_IN, min: 1, max: 300, needs: ['img2pdf', 'convert'],
    options: [sel('size', 'Taille de page', [{ value: 'auto', label: 'Taille de l\'image' }, { value: 'A4', label: 'A4' }, { value: 'Letter', label: 'Letter (US)' }])],
    async run(ctx) {
      const prep = []; let i = 0;
      for (const f of ctx.inputs) {
        if (['jpg', 'jpeg'].includes(f.ext)) { prep.push(f.path); continue; }
        const p = path.join(ctx.workDir, `p${String(++i).padStart(4, '0')}.png`); await must(ctx, 'convert', [...IM_LIMITS, imIn1(f), '-auto-orient', '-background', 'white', '-alpha', 'remove', '-alpha', 'off', `PNG:${p}`], `La lecture de ${f.name}`); prep.push(p);
      }
      const args = ctx.opts.size === 'auto' ? [] : ['--pagesize', ctx.opts.size, '--fit', 'into'];
      await must(ctx, 'img2pdf', [...args, '-o', outPath(ctx, 'images.pdf'), ...prep], 'La création du PDF'); ctx.report(`${prep.length} image(s) assemblée(s)`);
    } },
  { id: 'pdf-to-text', cat: 'pdf', icon: '📝', name: 'PDF vers texte', desc: 'Extrait le texte d\'un PDF (sans OCR).', accepts: ['pdf'], min: 1, max: 20, needs: ['pdftotext'], options: [],
    async run(ctx) { checkPdfs(ctx); for (const f of ctx.inputs) await must(ctx, 'pdftotext', ['-layout', f.path, outPath(ctx, `${f.base}.txt`)], `L'extraction de ${f.name}`); ctx.report('Texte extrait (un PDF scanné ne contient pas de texte : il faudrait un OCR)'); } },
  { id: 'pdf-protect', cat: 'pdf', icon: '🔒', name: 'Protéger par mot de passe', desc: 'Chiffre un PDF (AES-256).', accepts: ['pdf'], min: 1, max: 20, needs: ['qpdf'], options: [{ key: 'password', label: 'Mot de passe', type: 'password', maxLength: 100, default: '' }],
    async run(ctx) { checkPdfs(ctx); if (!ctx.opts.password) fail('Choisis un mot de passe.'); for (const f of ctx.inputs) await must(ctx, 'qpdf', ['--encrypt', ctx.opts.password, ctx.opts.password, '256', '--', f.path, outPath(ctx, `${f.base}_protege.pdf`)], `Le chiffrement de ${f.name}`); ctx.report('PDF protégé — garde bien le mot de passe, il est irrécupérable'); } },
  { id: 'pdf-unlock', cat: 'pdf', icon: '🔓', name: 'Déverrouiller un PDF', desc: 'Retire le mot de passe d\'un PDF dont tu connais le mot de passe.', accepts: ['pdf'], min: 1, max: 20, needs: ['qpdf'], options: [{ key: 'password', label: 'Mot de passe actuel', type: 'password', maxLength: 100, default: '' }],
    async run(ctx) { checkPdfs(ctx); for (const f of ctx.inputs) await must(ctx, 'qpdf', [`--password=${ctx.opts.password}`, '--decrypt', f.path, outPath(ctx, `${f.base}_deverrouille.pdf`)], `Le déverrouillage de ${f.name}`, { okCodes: [3] }); ctx.report('PDF déverrouillé'); } },
];

// ═══════════════════════════ Documents Office ═══════════════════════════════
async function soffice(ctx, f, target, extra = []) {
  const profile = path.join(ctx.workDir, 'lo'); fs.mkdirSync(profile, { recursive: true });
  const before = new Set(fs.readdirSync(ctx.outDir));
  const r = await ctx.exec('soffice', ['--headless', '--norestore', '--nolockcheck', '--nodefault', '--nologo', `-env:UserInstallation=file://${profile}`, ...extra, '--convert-to', target, '--outdir', ctx.outDir, f.path], { env: { HOME: ctx.workDir }, timeoutMs: 15 * 60_000 });
  if (r.cancelled) fail('Annulé.'); if (r.timedOut) fail('La conversion a pris trop de temps.');
  const made = fs.readdirSync(ctx.outDir).filter(n => !before.has(n));
  if (!made.length) fail(`La conversion de ${f.name} a échoué${r.stderr ? ` : ${r.stderr.trim().split('\n').slice(-1)[0].slice(0, 160)}` : ''}.`);
}
const office = [
  { id: 'office-to-pdf', cat: 'docs', icon: '📑', name: 'Document Office vers PDF', desc: 'Word, Excel, PowerPoint, LibreOffice, texte, HTML → PDF.', accepts: OFFICE_IN, min: 1, max: 20, needs: ['soffice'], heavy: true, options: [],
    async run(ctx) { for (const f of ctx.inputs) { ctx.report(`Conversion de ${f.name}…`); await soffice(ctx, f, 'pdf'); } ctx.report('Conversion terminée'); } },
  { id: 'doc-convert', cat: 'docs', icon: '🔁', name: 'Convertir un document', desc: 'Entre formats bureautiques (docx ⇄ odt ⇄ pdf ⇄ txt, xlsx ⇄ ods ⇄ csv, pptx ⇄ odp…).', accepts: [...OFFICE_IN, 'pdf'], min: 1, max: 20, needs: ['soffice'], heavy: true,
    options: [sel('target', 'Convertir en', ['pdf', 'docx', 'odt', 'rtf', 'txt', 'html', 'xlsx', 'ods', 'csv', 'pptx', 'odp'])],
    async run(ctx) {
      for (const f of ctx.inputs) { ctx.report(`Conversion de ${f.name}…`); const extra = f.ext === 'pdf' ? ['--infilter=writer_pdf_import'] : []; if (f.ext === 'pdf' && !['docx', 'odt', 'rtf', 'txt', 'html'].includes(ctx.opts.target)) fail('Un PDF peut être converti en docx, odt, rtf, txt ou html.'); await soffice(ctx, f, ctx.opts.target, extra); }
      ctx.report('Conversion terminée (la mise en page d\'un PDF converti en Word peut différer de l\'original)');
    } },
];

// ═════════════════════════════════ Images ══════════════════════════════════
const IMG_OUT = ['jpg', 'png', 'webp', 'gif', 'bmp', 'tiff', 'avif'];
const imOut = (fmt) => ({ jpg: 'JPEG', png: 'PNG', webp: 'WEBP', gif: 'GIF', bmp: 'BMP', tiff: 'TIFF', avif: 'AVIF' }[fmt]);
const images = [
  { id: 'image-convert', cat: 'images', icon: '🔀', name: 'Convertir des images', desc: 'JPG, PNG, WebP, GIF, BMP, TIFF, AVIF, HEIC → le format voulu.', accepts: IMG_IN, min: 1, max: 200, needs: ['convert'],
    options: [sel('format', 'Convertir en', IMG_OUT, 'jpg'), num('quality', 'Qualité (JPG / WebP / AVIF)', 1, 100, 88)],
    async run(ctx) {
      for (const f of ctx.inputs) { const fmt = ctx.opts.format; const flat = fmt === 'jpg' || fmt === 'bmp' ? ['-background', 'white', '-alpha', 'remove', '-alpha', 'off'] : [];
        await must(ctx, 'convert', [...IM_LIMITS, imIn(f), '-auto-orient', ...flat, '-quality', String(ctx.opts.quality), `${imOut(fmt)}:${outPath(ctx, `${f.base}.${fmt}`)}`], `La conversion de ${f.name}`); }
      ctx.report(`${ctx.inputs.length} image(s) convertie(s)`);
    } },
  { id: 'image-compress', cat: 'images', icon: '📉', name: 'Compresser des images', desc: 'Réduit le poids (qualité, dimensions, métadonnées) en gardant le format.', accepts: ['jpg', 'jpeg', 'png', 'webp'], min: 1, max: 300, needs: ['convert'],
    options: [num('quality', 'Qualité', 10, 100, 78), num('maxWidth', 'Largeur max en pixels (0 = inchangée)', 0, 20000, 0), { key: 'strip', label: 'Supprimer les métadonnées (EXIF, GPS)', type: 'bool', default: true }],
    async run(ctx) {
      let before = 0, after = 0;
      for (const f of ctx.inputs) { const ext = f.ext === 'jpeg' ? 'jpg' : f.ext; const out = outPath(ctx, `${f.base}_compresse.${ext}`);
        await must(ctx, 'convert', [...IM_LIMITS, imIn(f), '-auto-orient', ...(ctx.opts.maxWidth ? ['-resize', `${ctx.opts.maxWidth}x>`] : []), ...(ctx.opts.strip ? ['-strip'] : []), '-quality', String(ctx.opts.quality), ...(ext === 'png' ? ['-define', 'png:compression-level=9'] : []), ...(ext === 'jpg' ? ['-sampling-factor', '4:2:0', '-interlace', 'Plane'] : []), `${imOut(ext)}:${out}`], `La compression de ${f.name}`);
        before += f.size; if (sizeOf(out) >= f.size && !ctx.opts.maxWidth) fs.copyFileSync(f.path, out); after += sizeOf(out); }
      ctx.report(`${before} → ${after} octets (${before ? `−${Math.max(0, Math.round((1 - after / before) * 100))} %` : '0 %'})`);
    } },
  { id: 'image-resize', cat: 'images', icon: '📐', name: 'Redimensionner des images', desc: 'Par pourcentage, largeur ou hauteur.', accepts: IMG_IN, min: 1, max: 300, needs: ['convert'],
    options: [sel('mode', 'Mode', [{ value: 'percent', label: 'Pourcentage' }, { value: 'width', label: 'Largeur (px)' }, { value: 'height', label: 'Hauteur (px)' }]), num('value', 'Valeur', 1, 20000, 50)],
    async run(ctx) {
      const { mode, value } = ctx.opts; const geom = mode === 'percent' ? `${Math.min(value, 400)}%` : mode === 'width' ? `${value}x` : `x${value}`;
      for (const f of ctx.inputs) { const ext = ['jpeg'].includes(f.ext) ? 'jpg' : (IMG_OUT.includes(f.ext) ? f.ext : 'png'); await must(ctx, 'convert', [...IM_LIMITS, imIn(f), '-auto-orient', '-resize', geom, `${imOut(ext)}:${outPath(ctx, `${f.base}_${mode}${value}.${ext}`)}`], `Le redimensionnement de ${f.name}`); }
      ctx.report('Images redimensionnées');
    } },
];

// ═══════════════════════════════ Médias (ffmpeg) ═════════════════════════════
export async function ffprobeDuration(ctx, file) { const r = await ctx.exec('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]); const d = parseFloat(r.stdout); return Number.isFinite(d) ? d : 0; }
export async function ff(ctx, f, args, out, label, { duration } = {}) {
  const dur = duration ?? await ffprobeDuration(ctx, f.path); const th = process.env.TOOLS_FFMPEG_THREADS ?? '0';
  const r = await ctx.exec('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-threads', th, '-i', f.path, ...args, out], { timeoutMs: parseFloat(process.env.TOOLS_MEDIA_TIMEOUT_MIN ?? '240') * 60_000,
    onStdoutLine: (l) => { const m = /^out_time_(?:us|ms)=(\d+)/.exec(l); if (m && dur) ctx.report(`${label} : ${Math.min(99, Math.round(Number(m[1]) / 1e6 / dur * 100))} %`, Math.min(99, Number(m[1]) / 1e6 / dur * 100)); } });
  if (r.cancelled) fail('Annulé.'); if (r.timedOut) fail(`${label} : trop long, arrêté.`);
  if (r.code !== 0 || !sizeOf(out)) fail(`${label} a échoué : ${String(r.stderr).trim().split('\n').slice(-1)[0].slice(0, 200) || 'fichier non lisible'}`);
}
const media = [
  { id: 'video-convert', cat: 'media', icon: '🎞️', name: 'Convertir une vidéo', desc: 'MP4 (H.264), WebM (VP9), MKV, MOV.', accepts: VID_IN, min: 1, max: 10, needs: ['ffmpeg', 'ffprobe'], heavy: true,
    options: [sel('format', 'Format', ['mp4', 'webm', 'mkv', 'mov']), sel('quality', 'Qualité', [{ value: '20', label: 'Haute' }, { value: '24', label: 'Bonne' }, { value: '28', label: 'Légère' }], '24')],
    async run(ctx) {
      for (const f of ctx.inputs) { const fmt = ctx.opts.format; const crf = ctx.opts.quality; const v = fmt === 'webm' ? ['-c:v', 'libvpx-vp9', '-crf', String(Number(crf) + 6), '-b:v', '0', '-row-mt', '1', '-c:a', 'libopus'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', ...(fmt === 'mp4' || fmt === 'mov' ? ['-movflags', '+faststart'] : [])];
        await ff(ctx, f, v, outPath(ctx, `${f.base}.${fmt}`), `Conversion de ${f.name}`); }
      ctx.report('Conversion terminée');
    } },
  { id: 'video-compress', cat: 'media', icon: '📦', name: 'Compresser une vidéo', desc: 'Réduit fortement le poids (H.264), avec limite de hauteur optionnelle.', accepts: VID_IN, min: 1, max: 10, needs: ['ffmpeg', 'ffprobe'], heavy: true,
    options: [num('crf', 'Compression (18 = qualité, 35 = très léger)', 18, 38, 28), sel('maxHeight', 'Hauteur max', [{ value: '0', label: 'Inchangée' }, { value: '1080', label: '1080p' }, { value: '720', label: '720p' }, { value: '480', label: '480p' }], '0'), sel('preset', 'Vitesse', [{ value: 'veryfast', label: 'Rapide' }, { value: 'medium', label: 'Équilibrée' }, { value: 'slow', label: 'Lente (plus petit)' }], 'veryfast')],
    async run(ctx) {
      for (const f of ctx.inputs) { const vf = ctx.opts.maxHeight !== '0' ? ['-vf', `scale=-2:'min(${ctx.opts.maxHeight},ih)'`] : []; const out = outPath(ctx, `${f.base}_compresse.mp4`);
        await ff(ctx, f, [...vf, '-c:v', 'libx264', '-preset', ctx.opts.preset, '-crf', String(ctx.opts.crf), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart'], out, `Compression de ${f.name}`); ctx.report(`${f.name} : ${f.size} → ${sizeOf(out)} octets`); }
    } },
  { id: 'audio-extract', cat: 'media', icon: '🎧', name: 'Extraire / convertir l\'audio', desc: 'Piste audio d\'une vidéo, ou conversion audio (MP3, M4A, Opus, FLAC, WAV).', accepts: [...VID_IN, ...AUD_IN], min: 1, max: 30, needs: ['ffmpeg', 'ffprobe'], heavy: true,
    options: [sel('format', 'Format', AUDIO_FORMATS.filter(x => x !== 'aac'), 'mp3'), sel('bitrate', 'Qualité (MP3 / M4A / Opus)', [{ value: '320k', label: '320 kbit/s' }, { value: '192k', label: '192 kbit/s' }, { value: '128k', label: '128 kbit/s' }], '192k')],
    async run(ctx) {
      const codec = { mp3: ['-c:a', 'libmp3lame'], m4a: ['-c:a', 'aac'], opus: ['-c:a', 'libopus'], flac: ['-c:a', 'flac'], wav: ['-c:a', 'pcm_s16le'] };
      for (const f of ctx.inputs) { const fmt = ctx.opts.format; await ff(ctx, f, ['-vn', ...codec[fmt], ...(['mp3', 'm4a', 'opus'].includes(fmt) ? ['-b:a', ctx.opts.bitrate] : [])], outPath(ctx, `${f.base}.${fmt}`), `Audio de ${f.name}`); }
      ctx.report('Audio prêt');
    } },
  { id: 'video-trim', cat: 'media', icon: '✂️', name: 'Couper une vidéo', desc: 'Garde uniquement un passage (début → fin).', accepts: VID_IN, min: 1, max: 1, needs: ['ffmpeg', 'ffprobe'], heavy: true,
    options: [txt('start', 'Début (ex. 1:30 ou 90)', { pattern: TIME_RE, default: '0' }), txt('end', 'Fin (ex. 2:45) — vide = jusqu\'à la fin', { pattern: TIME_RE, default: '' }), sel('mode', 'Méthode', [{ value: 'fast', label: 'Rapide (sans réencoder, coupe à l\'image clé)' }, { value: 'precise', label: 'Précise (réencode)' }])],
    async run(ctx) {
      const f = ctx.inputs[0]; const ext = path.extname(f.name) || '.mp4'; const base = ctx.opts.mode === 'fast' ? ['-c', 'copy', '-avoid_negative_ts', 'make_zero'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-c:a', 'aac'];
      const win = ['-ss', ctx.opts.start, ...(ctx.opts.end ? ['-to', ctx.opts.end] : [])]; const dur = await ffprobeDuration(ctx, f.path);
      const r = await ctx.exec('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', ...win, '-i', f.path, ...base, outPath(ctx, `${f.base}_coupe${ext}`)], { timeoutMs: 60 * 60_000 }); void dur;
      if (r.code !== 0) fail(`La coupe a échoué : ${r.stderr.trim().split('\n').slice(-1)[0].slice(0, 200)}`); ctx.report('Passage extrait');
    } },
  { id: 'video-to-gif', cat: 'media', icon: '🌀', name: 'Vidéo vers GIF', desc: 'Crée un GIF animé (palette optimisée).', accepts: VID_IN, min: 1, max: 5, needs: ['ffmpeg', 'ffprobe'], heavy: true,
    options: [num('fps', 'Images par seconde', 5, 30, 12), num('width', 'Largeur (px)', 120, 1280, 480), txt('start', 'Début (optionnel)', { pattern: TIME_RE, default: '' }), num('seconds', 'Durée max (secondes)', 1, 60, 10)],
    async run(ctx) {
      for (const f of ctx.inputs) { const r = await ctx.exec('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', ...(ctx.opts.start ? ['-ss', ctx.opts.start] : []), '-t', String(ctx.opts.seconds), '-i', f.path, '-vf', `fps=${ctx.opts.fps},scale=${ctx.opts.width}:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse`, outPath(ctx, `${f.base}.gif`)], { timeoutMs: 30 * 60_000 });
        if (r.code !== 0) fail(`La création du GIF a échoué : ${r.stderr.trim().split('\n').slice(-1)[0].slice(0, 200)}`); }
      ctx.report('GIF créé');
    } },
];

// ═══════════════════════════ Téléchargement par lien ════════════════════════
const DL_ERRORS = { private: 'Contenu privé.', login_required: 'Ce site demande une connexion (cookies.txt requis).', not_found: 'Contenu introuvable.', unsupported: 'Lien non pris en charge.', blocked: 'Le site a refusé la requête.', rate_limited: 'Le site limite le serveur, réessaie plus tard.', geo: 'Indisponible dans ce pays.', too_big: 'Plus de place disponible.',
  bot_check: 'YouTube demande une vérification anti-robot : ajoute le cookies.txt du propriétaire (il sera réutilisé automatiquement).', cookies_rejected: 'Le fichier de cookies configuré a été refusé (session expirée) : ré-exporte-le, rien d\'autre à changer.', cookies_expired: 'Le fichier de cookies configuré a expiré : ré-exporte-le, rien d\'autre à changer.', age: 'Contenu à limite d\'âge : cookies.txt connecté requis.', age_thumb: 'Miniature non accessible publiquement (vidéo privée ou à limite d\'âge sans cookies).', live_not_ended: 'Direct ou première à venir : réessaie quand il sera terminé.', members_only: 'Réservé aux membres.' };
const download = [
  { id: 'media-download', cat: 'download', icon: '⬇️', name: 'Télécharger depuis un lien', desc: 'YouTube, Twitch (VOD, clips), TikTok (sans filigrane si possible), Instagram, X/Twitter, Reddit, Vimeo, SoundCloud… (1000+ sites). Respecte les droits d\'auteur et les conditions des plateformes.', accepts: [], min: 0, max: 0, needs: ['yt-dlp'], noUpload: true, heavy: true,
    options: [txt('url', 'Lien', { maxLength: 500, default: '' }), sel('mode', 'Type', [{ value: 'video', label: 'Vidéo' }, { value: 'audio', label: 'Audio seulement' }, { value: 'thumbnail', label: 'Miniature' }, { value: 'subtitles', label: 'Sous-titres' }, { value: 'info', label: 'Métadonnées (.json)' }]),
      sel('quality', 'Qualité vidéo max', QUALITIES.map(q => ({ value: q, label: q === 'best' ? 'Meilleure' : `${q}p` })), '1080'), sel('format', 'Format (vide = auto)', [{ value: 'auto', label: 'Automatique' }, ...[...VIDEO_FORMATS, ...AUDIO_FORMATS, ...IMAGE_FORMATS].map(x => ({ value: x, label: x }))], 'auto'),
      { key: 'playlist', label: 'Toute la playlist / page (max 100)', type: 'bool', default: false }, { key: 'allSizes', label: 'Miniatures YouTube : toutes les tailles (sinon la meilleure)', type: 'bool', default: false }],
    async run(ctx) {
      let url; try { url = await assertPublicUrl(ctx.opts.url); } catch (e) { fail(e.message === 'private_url' ? 'Ce lien vise une adresse privée : refusé.' : 'Lien invalide.'); }
      const plat = detectPlatform(url); ctx.report(`Téléchargement depuis ${plat.name}…`);
      const spec = { url, mode: ctx.opts.mode, quality: ctx.opts.quality, format: ctx.opts.format === 'auto' ? undefined : ctx.opts.format, playlist: ctx.opts.playlist, maxItems: ctx.opts.playlist ? 100 : 0 };
      const ck = loadCookies(plat.id);                                    // même configuration que le bot (YOUTUBE_COOKIES_FILE, YTDLP_COOKIES_FILE…) : rien à fournir
      if (plat.id === 'youtube' && ctx.opts.mode === 'thumbnail') {       // miniatures : CDN public (directs et limite d'âge compris)
        const t = await fetchYoutubeThumbnails({ url, outDir: ctx.outDir, format: ['jpg', 'png', 'webp'].includes(ctx.opts.format) ? ctx.opts.format : 'jpg', all: ctx.opts.allSizes === true, signal: ctx.signal });
        if (!t.ok) fail(DL_ERRORS[t.errCode === 'age_thumb' && ck ? 'cookies_rejected' : t.errCode] ?? DL_ERRORS.not_found);
        ctx.report(`${t.files.length} miniature(s) récupérée(s)`); return;
      }
      const copy = cookieCopy(ck?.text, ctx.workDir);
      try {
        const args = buildArgs(spec, { outDir: ctx.outDir, cookiesFile: copy.file, budgetBytes: ctx.freeBytes?.(), bin: process.env.YTDLP_BIN || 'yt-dlp' });
        const r = await runYtDlp(args, { outDir: ctx.outDir, signal: ctx.signal, bin: process.env.YTDLP_BIN || 'yt-dlp', timeoutMs: 4 * 3600_000, budgetBytes: ctx.freeBytes?.() ?? Infinity, onProgress: p => ctx.report(`Téléchargement : ${p.total ? Math.round(p.downloaded / p.total * 100) : '…'} %`, p.total ? p.downloaded / p.total * 100 : undefined) });
        if (r.cancelled) fail('Annulé.'); if (r.code !== 0 || !r.files.length) fail(DL_ERRORS[remapCookieError(r.errCode, ck)] ?? 'Le téléchargement a échoué.');
        ctx.report(`${r.files.length} fichier(s) téléchargé(s)`);
      } finally { copy.cleanup(); }
    } },
];

export const BASE_TOOLS = [...pdf, ...office, ...images, ...media, ...download];
export const BASE_CATEGORIES = [
  { id: 'universal', name: 'Convertir & compresser', icon: '✨' }, { id: 'pdf', name: 'PDF', icon: '📕' }, { id: 'docs', name: 'Documents', icon: '📑' }, { id: 'images', name: 'Images', icon: '🖼️' },
  { id: 'archives', name: 'Archives', icon: '🗃️' }, { id: 'media', name: 'Audio & vidéo', icon: '🎬' }, { id: 'download', name: 'Téléchargement', icon: '⬇️' }, { id: 'creator', name: 'Créer', icon: '🛠️' },
];
export const toolAvailable = (t) => (t.gate ? t.gate() : true) && (t.needs ?? []).every(b => have(b));
export const publicTool = (t) => ({ id: t.id, cat: t.cat, icon: t.icon, name: t.name, desc: t.desc, accepts: t.accepts, min: t.min, max: t.max, noUpload: !!t.noUpload, heavy: !!t.heavy, batchable: !t.combine && !t.noUpload && t.min <= 1, available: toolAvailable(t), missing: [...(t.needs ?? []).filter(b => !have(b)), ...(t.gate && !t.gate() ? [t.gateName ?? 'désactivé'] : [])],
  options: t.options.map(o => ({ key: o.key, label: o.label, type: o.type, choices: o.choices, min: o.min, max: o.max, default: o.default, maxLength: o.maxLength, multiline: !!o.multiline, secret: !!o.secret })) });
