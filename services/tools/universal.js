// services/tools/universal.js — « Convertir » et « Compresser » universels : le format RÉEL est détecté (octets magiques), seules les conversions
// qui existent vraiment sont proposées (formats.js), et un résultat qui ne fait pas gagner de place est écarté (jamais de fichier plus gros).
import fs from 'node:fs';
import path from 'node:path';
import { have } from './exec.js';
import { ToolError, fail, sel, num, txt, must, ff, ffprobeDuration, sizeOf, IM_LIMITS, uniq } from './registry.js';
import { capabilities, targetsFor, targetLabel, ALREADY_COMPRESSED, LABEL } from './formats.js';
import { extractTo, packFrom, isLaterVolume } from './archive-tools.js';
import { safeName, rmrf } from '../common/safe.js';

const IMC = { jpg: 'JPEG', png: 'PNG', webp: 'WEBP', gif: 'GIF', bmp: 'BMP', tiff: 'TIFF', avif: 'AVIF', heic: 'HEIC' };
const imIn = (p, fmt) => `${IMC[fmt]}:${p}${fmt === 'gif' ? '[0]' : ''}`;
const flat = (t) => (t === 'jpg' || t === 'bmp' ? ['-background', 'white', '-alpha', 'remove', '-alpha', 'off'] : []);

async function toImageFile(ctx, f, workName) {              // HEIC : heif-convert si ImageMagick ne sait pas le lire
  const c = capabilities(); if (f.format !== 'heic' || c.heicRead) return f.path;
  const out = path.join(ctx.workDir, `${workName}.jpg`); await must(ctx, 'heif-convert', [f.path, out], 'La lecture HEIC'); return out;
}
async function soffice(ctx, f, target, extra = []) {
  const profile = path.join(ctx.workDir, 'lo'); fs.mkdirSync(profile, { recursive: true }); const before = new Set(fs.readdirSync(ctx.outDir));
  const r = await ctx.exec('soffice', ['--headless', '--norestore', '--nolockcheck', '--nodefault', '--nologo', `-env:UserInstallation=file://${profile}`, ...extra, '--convert-to', target, '--outdir', ctx.outDir, f.path], { env: { HOME: ctx.workDir }, timeoutMs: 15 * 60_000 });
  if (r.cancelled) fail('Annulé.'); if (r.timedOut) fail('La conversion a pris trop de temps.');
  const made = fs.readdirSync(ctx.outDir).filter(n => !before.has(n)); if (!made.length) fail(`La conversion a échoué${r.stderr ? ` : ${r.stderr.trim().split('\n').slice(-1)[0].slice(0, 140)}` : ''}.`); return made;
}
const AUDIO_CODEC = { mp3: ['-c:a', 'libmp3lame', '-b:a', '192k'], wav: ['-c:a', 'pcm_s16le'], flac: ['-c:a', 'flac'], aac: ['-c:a', 'aac', '-b:a', '192k'], m4a: ['-c:a', 'aac', '-b:a', '192k'], opus: ['-c:a', 'libopus', '-b:a', '128k'], ogg: ['-c:a', 'libvorbis', '-q:a', '5'] };
const VIDEO_CODEC = { mp4: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart'], mov: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac'], mkv: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-c:a', 'aac'],
  webm: ['-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-row-mt', '1', '-c:a', 'libopus'], avi: ['-c:v', 'mpeg4', '-q:v', '4', '-c:a', 'libmp3lame'] };

export async function convertOne(ctx, f, target) {
  const base = f.base; const t = target; const kind = f.kind;
  if (kind === 'image') {
    const src = await toImageFile(ctx, f, `h${f.id}`); const fmt = src === f.path ? f.format : 'jpg';
    if (t === 'pdf') { const png = path.join(ctx.workDir, `p${f.id}.png`); await must(ctx, 'convert', [...IM_LIMITS, imIn(src, fmt) + (fmt === 'gif' ? '' : '[0]'), '-auto-orient', '-background', 'white', '-alpha', 'remove', '-alpha', 'off', `PNG:${png}`], 'La lecture'); await must(ctx, 'img2pdf', ['-o', path.join(ctx.outDir, uniq(ctx.outDir, `${base}.pdf`)), png], 'Le PDF'); return `${base}.pdf`; }
    const out = uniq(ctx.outDir, `${base}.${t}`); await must(ctx, 'convert', [...IM_LIMITS, imIn(src, fmt), '-auto-orient', ...flat(t), '-quality', '88', `${IMC[t]}:${path.join(ctx.outDir, out)}`], `La conversion de ${f.name}`); return out;
  }
  if (f.format === 'pdf') {
    if (t === 'txt') { const out = uniq(ctx.outDir, `${base}.txt`); await must(ctx, 'pdftotext', ['-layout', f.path, path.join(ctx.outDir, out)], 'L\'extraction'); return out; }
    const n = parseInt((await ctx.exec('qpdf', ['--show-npages', f.path])).stdout, 10); if (!n) fail('PDF illisible ou protégé par mot de passe.'); if (n > 300) fail('PDF de plus de 300 pages : utilise « PDF vers images » avec une plage.');
    const dir = path.join(ctx.outDir, uniq(ctx.outDir, `${base}_pages`)); fs.mkdirSync(dir); await must(ctx, 'pdftoppm', [t === 'jpg' ? '-jpeg' : '-png', '-r', '150', f.path, path.join(dir, base)], 'La conversion', { timeoutMs: 30 * 60_000 }); return path.basename(dir);
  }
  if (['doc', 'sheet', 'slides'].includes(kind)) { const made = await soffice(ctx, f, t); return made[0]; }
  if (kind === 'audio') { const out = uniq(ctx.outDir, `${base}.${t}`); await ff(ctx, f, ['-vn', ...AUDIO_CODEC[t]], path.join(ctx.outDir, out), `Audio de ${f.name}`); return out; }
  if (kind === 'video') {
    if (t === 'gif') { const out = uniq(ctx.outDir, `${base}.gif`); await ff(ctx, f, ['-t', '15', '-vf', 'fps=12,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse'], path.join(ctx.outDir, out), 'GIF'); return out; }
    if (t.startsWith('audio:')) { const a = t.slice(6); const out = uniq(ctx.outDir, `${base}.${a}`); await ff(ctx, f, ['-vn', ...AUDIO_CODEC[a]], path.join(ctx.outDir, out), `Audio de ${f.name}`); return out; }
    const out = uniq(ctx.outDir, `${base}.${t}`); const dur = await ffprobeDuration(ctx, f.path);
    // MKV/MOV/MP4 ↔ : on essaie d'abord un simple changement de conteneur (sans réencodage, quasi instantané), sinon on réencode
    if (['mp4', 'mkv', 'mov', 'webm'].includes(t) && ['mp4', 'mkv', 'mov', 'webm'].includes(f.format)) { const r = await ctx.exec('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-i', f.path, '-map', '0:v:0?', '-map', '0:a?', '-c', 'copy', ...(t === 'mp4' || t === 'mov' ? ['-movflags', '+faststart'] : []), path.join(ctx.outDir, out)], { timeoutMs: 60 * 60_000 }); if (r.code === 0 && sizeOf(path.join(ctx.outDir, out))) return out; fs.rmSync(path.join(ctx.outDir, out), { force: true }); }
    await ff(ctx, f, VIDEO_CODEC[t], path.join(ctx.outDir, out), `Conversion de ${f.name}`, { duration: dur }); return out;
  }
  if (kind === 'archive') { if (isLaterVolume(f.name)) fail('Volume suivant : utilisé avec le premier.'); const tree = path.join(ctx.workDir, `t${f.id}`); try { await extractTo(ctx, f, tree, {}); const made = await packFrom(ctx, tree, f.base.replace(/\.(tar|7z|zip|001)$/gi, ''), { format: t, level: 'normal' }); return made[0]; } finally { rmrf(tree); } }
  fail('Conversion non prise en charge.');
}

export const universalTools = [
  { id: 'convert-any', cat: 'universal', icon: '✨', name: 'Convertir (tout format)', desc: 'Détecte le vrai format de chaque fichier et ne propose que les conversions réellement possibles sur ce serveur.', accepts: ['*'], min: 1, max: 200, needs: [], heavy: true, expand: 2,
    options: [txt('target', 'Convertir en (voir les choix proposés après l\'envoi)', { maxLength: 20, default: '', pattern: /^[a-z0-9:.]{2,20}$/ })],
    async run(ctx) {
      const t = ctx.opts.target; if (!t) fail('Choisis le format de sortie.'); let ok = 0;
      for (const f of ctx.inputs) {
        if (f.format === t || (f.format === 'unknown')) { ctx.item({ name: f.name, status: 'skipped', note: f.format === 'unknown' ? 'format non reconnu' : 'déjà dans ce format' }); continue; }
        if (!targetsFor(f.format).includes(t)) { ctx.item({ name: f.name, status: 'failed', note: `${LABEL[f.format] ?? f.format} → ${targetLabel(t)} : conversion impossible ici` }); continue; }
        ctx.report(`Conversion de ${f.name} → ${targetLabel(t)}…`);
        try { const o = await convertOne(ctx, f, t); const sz = (() => { try { const st = fs.statSync(path.join(ctx.outDir, o)); return st.isFile() ? st.size : null; } catch { return null; } })(); ctx.item({ name: o, status: 'ok', inSize: f.size, outSize: sz, note: f.mismatch ? `le contenu est en réalité du ${LABEL[f.format]}` : '' }); ok++; }
        catch (e) { if (!(e instanceof ToolError)) throw e; if (ctx.signal.aborted) throw e; ctx.item({ name: f.name, status: 'failed', note: e.message }); }
      }
      ctx.report(`${ok}/${ctx.inputs.length} fichier(s) converti(s)`);
    } },
  { id: 'compress-any', cat: 'universal', icon: '🗜️', name: 'Compresser (tout fichier)', desc: 'Choisit la bonne méthode selon le format réel (images, vidéo, audio, PDF, autres) et ne recompresse pas ce qui l\'est déjà. Un résultat plus gros est écarté.', accepts: ['*'], min: 1, max: 200, needs: [], heavy: true, expand: 1.5,
    options: [sel('level', 'Niveau', [{ value: 'balanced', label: 'Équilibré (recommandé)' }, { value: 'light', label: 'Qualité maximale' }, { value: 'strong', label: 'Compression maximale' }], 'balanced'), num('maxWidth', 'Images : largeur max en pixels (0 = inchangée)', 0, 20000, 0), sel('maxHeight', 'Vidéos : hauteur max', [{ value: '0', label: 'Inchangée' }, { value: '1080', label: '1080p' }, { value: '720', label: '720p' }, { value: '480', label: '480p' }], '0')],
    async run(ctx) {
      const L = { light: { q: 90, crf: 22, ab: '192k', gs: '/printer' }, balanced: { q: 78, crf: 26, ab: '128k', gs: '/ebook' }, strong: { q: 62, crf: 31, ab: '96k', gs: '/screen' } }[ctx.opts.level]; const c = capabilities();
      for (const f of ctx.inputs) {
        const keep = (tmp, name, note = '') => { const sz = sizeOf(tmp); if (!sz || sz >= f.size) { fs.rmSync(tmp, { force: true }); ctx.item({ name: f.name, status: 'skipped', inSize: f.size, outSize: f.size, note: 'aucun gain : fichier original conservé tel quel' }); return; } fs.renameSync(tmp, path.join(ctx.outDir, uniq(ctx.outDir, name))); ctx.item({ name, status: 'ok', inSize: f.size, outSize: sz, note: `−${Math.round((1 - sz / f.size) * 100)} %${note ? ` · ${note}` : ''}` }); };
        const tmpOut = (ext) => path.join(ctx.workDir, `c_${f.id}.${ext}`);
        try {
          ctx.report(`Compression de ${f.name}…`);
          if (ALREADY_COMPRESSED.has(f.format) && f.kind !== 'image') { ctx.item({ name: f.name, status: 'skipped', inSize: f.size, outSize: f.size, note: `${LABEL[f.format]} est déjà compressé` }); continue; }
          if (f.kind === 'image' && ['jpg', 'png', 'webp'].includes(f.format)) { const o = tmpOut(f.format); await must(ctx, 'convert', [...IM_LIMITS, imIn(f.path, f.format), '-auto-orient', ...(ctx.opts.maxWidth ? ['-resize', `${ctx.opts.maxWidth}x>`] : []), '-strip', '-quality', String(L.q), ...(f.format === 'png' ? ['-define', 'png:compression-level=9'] : []), `${IMC[f.format]}:${o}`], 'La compression'); keep(o, `${f.base}_compresse.${f.format}`); }
          else if (f.kind === 'video' && c.ffmpeg) { const o = tmpOut('mp4'); const vf = ctx.opts.maxHeight !== '0' ? ['-vf', `scale=-2:'min(${ctx.opts.maxHeight},ih)'`] : []; await ff(ctx, f, [...vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', String(L.crf), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', L.ab, '-movflags', '+faststart'], o, `Vidéo ${f.name}`); keep(o, `${f.base}_compresse.mp4`); }
          else if (f.kind === 'audio' && c.ffmpeg) { const fmt = f.format === 'mp3' && c.mp3 ? 'mp3' : c.opus ? 'opus' : 'm4a'; const o = tmpOut(fmt); await ff(ctx, f, ['-vn', ...(fmt === 'mp3' ? ['-c:a', 'libmp3lame'] : fmt === 'opus' ? ['-c:a', 'libopus'] : ['-c:a', 'aac']), '-b:a', L.ab], o, `Audio ${f.name}`); keep(o, `${f.base}_compresse.${fmt}`, fmt === f.format ? '' : `converti en ${fmt}`); }
          else if (f.format === 'pdf' && (c.gs || c.qpdf)) { const o = tmpOut('pdf'); if (c.gs) await must(ctx, 'gs', ['-sDEVICE=pdfwrite', '-dCompatibilityLevel=1.5', `-dPDFSETTINGS=${L.gs}`, '-dNOPAUSE', '-dQUIET', '-dBATCH', '-dSAFER', `-sOutputFile=${o}`, f.path], 'La compression PDF', { timeoutMs: 20 * 60_000 }); else await must(ctx, 'qpdf', ['--object-streams=generate', '--recompress-flate', '--compression-level=9', f.path, o], 'La compression PDF', { okCodes: [3] }); keep(o, `${f.base}_compresse.pdf`, c.gs ? '' : 'moteur léger'); }
          else if (f.format === 'heic' || f.format === 'avif') ctx.item({ name: f.name, status: 'skipped', inSize: f.size, outSize: f.size, note: 'déjà très compressé' });
          else {                                        // tout le reste : archive 7Z (ou tar.xz) d'un seul fichier — seulement si c'est vraiment plus petit
            const src = path.join(ctx.workDir, `s${f.id}`); fs.mkdirSync(src, { recursive: true }); fs.linkSync(f.path, path.join(src, safeName(f.name))); const fmt = have('7z') ? '7z' : 'tar.xz'; const made = await packFrom(ctx, src, `${f.base}`, { format: fmt, level: ctx.opts.level === 'strong' ? 'ultra' : 'normal' }); const p = path.join(ctx.outDir, made[0]); const sz = sizeOf(p);
            if (sz >= f.size * 0.97) { fs.rmSync(p, { force: true }); ctx.item({ name: f.name, status: 'skipped', inSize: f.size, outSize: f.size, note: 'peu compressible : conservé tel quel' }); } else ctx.item({ name: made[0], status: 'ok', inSize: f.size, outSize: sz, note: `−${Math.round((1 - sz / f.size) * 100)} %` });
            rmrf(src);
          }
        } catch (e) { if (!(e instanceof ToolError)) throw e; if (ctx.signal.aborted) throw e; ctx.item({ name: f.name, status: 'failed', note: e.message }); }
      }
      const done = ctx.inputs.length; ctx.report(`${done} fichier(s) examiné(s)`);
    } },
];
