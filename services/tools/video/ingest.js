// services/tools/video/ingest.js — « Lecteur vidéo » : prépare une vidéo pour le web (MP4 H.264/AAC ou WebM) sur ORACLE, la range sur l'ASUS
// dans saved/videos/<id>/, génère l'affiche et les sous-titres (WebVTT), et l'enregistre dans la bibliothèque.
// Principe : on ne RÉENCODE QUE si nécessaire. Compatible → on garde le fichier (déplacé sur l'ASUS, sans retransférer). Conteneur seul à changer
// (MKV…) → remux sans perte (secondes). Codec incompatible (HEVC, Hi10P, 4:2:2, AV1 sur MP4…) → transcodage H.264 (lent sur 2 cœurs : tâche de fond).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fail, sel, num, txt, must, ff, sizeOf } from '../registry.js';
import { run, have } from '../exec.js';
import { safeName } from '../../common/safe.js';
import { library } from './library.js';

export const VIDEO_IN = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'ts', 'm2ts', 'mts', 'flv', 'wmv', '3gp', 'mpg', 'mpeg', 'ogv'];
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text', 'microdvd', 'subviewer']);
const IMAGE_SUBS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);
const MP4_AUDIO_OK = new Set(['aac', 'mp3']); const WEBM_VIDEO_OK = new Set(['vp8', 'vp9', 'av1']); const WEBM_AUDIO_OK = new Set(['opus', 'vorbis']);
export const newVideoId = () => crypto.randomBytes(12).toString('base64url');

export async function probe(ctx, file) {
  const r = await ctx.exec('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { maxOut: 4_000_000, timeoutMs: 120_000 });
  if (r.code !== 0) fail('Fichier vidéo illisible ou corrompu.'); let j; try { j = JSON.parse(r.stdout); } catch { fail('Fichier vidéo illisible.'); }
  const vs = (j.streams ?? []).filter(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1); const v = vs[0]; if (!v) fail('Aucune piste vidéo dans ce fichier.');
  const audio = (j.streams ?? []).filter(s => s.codec_type === 'audio').map((s, i) => ({ i, codec: s.codec_name, lang: s.tags?.language ?? '', title: s.tags?.title ?? '', ch: s.channels, def: s.disposition?.default === 1 }));
  const subs = (j.streams ?? []).filter(s => s.codec_type === 'subtitle').map((s, i) => ({ i, codec: s.codec_name, lang: s.tags?.language ?? '', title: s.tags?.title ?? '', def: s.disposition?.default === 1 }));
  const dur = parseFloat(j.format?.duration) || parseFloat(v.duration) || 0;
  return { container: String(j.format?.format_name ?? ''), duration: dur, width: v.width, height: v.height, vcodec: v.codec_name, profile: v.profile ?? '', pixfmt: v.pix_fmt ?? '', fps: (() => { const [a, b] = String(v.avg_frame_rate ?? '0/1').split('/').map(Number); return b ? Math.round(a / b * 100) / 100 : 0; })(), audio, subs, bitrate: parseInt(j.format?.bit_rate, 10) || 0, size: parseInt(j.format?.size, 10) || 0 };
}
/** Le fichier MP4 a-t-il son index (moov) au début ? (lecture progressive / avance rapide sans tout télécharger) */
export function hasFaststart(file) { try { const fd = fs.openSync(file, 'r'); try { let pos = 0; const head = Buffer.alloc(16); for (let n = 0; n < 12; n++) { if (fs.readSync(fd, head, 0, 16, pos) < 8) return false; let size = head.readUInt32BE(0); const type = head.subarray(4, 8).toString('latin1'); if (type === 'moov') return true; if (type === 'mdat') return false; if (size === 1) size = Number(head.readBigUInt64BE(8)); if (size < 8) return false; pos += size; } return false; } finally { fs.closeSync(fd); } } catch { return false; } }

/** Décide quoi faire. Retourne { mode:'copy'|'remux'|'transcode', ext, reasons[] } */
export function plan(p, f, o) {
  const reasons = []; const a = p.audio[Math.min(o.audioTrack, Math.max(0, p.audio.length - 1))]; const ext = f.ext;
  const h264ok = p.vcodec === 'h264' && ['yuv420p', 'yuvj420p'].includes(p.pixfmt);
  if (p.vcodec === 'h264' && !h264ok) reasons.push(`H.264 ${p.profile || ''} ${p.pixfmt} non lisible par les navigateurs (8 bits 4:2:0 requis)`);
  else if (p.vcodec !== 'h264' && !WEBM_VIDEO_OK.has(p.vcodec)) reasons.push(`codec vidéo ${p.vcodec} non lisible partout`);
  const webm = WEBM_VIDEO_OK.has(p.vcodec) && (!a || WEBM_AUDIO_OK.has(a.codec));
  const mp4Audio = !a || MP4_AUDIO_OK.has(a.codec);
  if (a && !mp4Audio && !webm) reasons.push(`audio ${a.codec} non lisible dans un MP4 web → converti en AAC`);
  const forceT = o.burnSub >= 0 || (o.maxHeight !== '0' && p.height > Number(o.maxHeight)); if (o.burnSub >= 0) reasons.push('sous-titres incrustés dans l\'image'); if (o.maxHeight !== '0' && p.height > Number(o.maxHeight)) reasons.push(`réduction à ${o.maxHeight}p`);
  if (forceT || (!h264ok && !webm)) return { mode: 'transcode', ext: 'mp4', reasons };
  if (webm && p.vcodec !== 'h264') return { mode: ['webm', 'mkv'].includes(ext) && p.audio.length <= 1 && /webm/.test(p.container) ? 'copy' : 'remux', ext: 'webm', reasons };
  if (!mp4Audio) return { mode: 'remux', ext: 'mp4', audioTranscode: true, reasons };                 // vidéo copiée, audio → AAC
  if (['mp4', 'm4v', 'mov'].includes(ext) && /mp4|mov/.test(p.container) && hasFaststart(f.path) && p.audio.length <= 1 && (!a || a.i === 0)) return { mode: 'copy', ext: 'mp4', reasons };
  return { mode: 'remux', ext: 'mp4', reasons };
}
const vttName = (i, lang) => `sub-${i}-${safeName(lang || 'und', 'und', 10)}.vtt`;

export const videoTools = [
  { id: 'video-host', cat: 'media', icon: '🎬', name: 'Lecteur vidéo', desc: 'Héberge une vidéo (stockée sur l\'ASUS) avec une page de lecture et un code iframe. Convertit seulement si nécessaire.', accepts: VIDEO_IN, min: 1, max: 1, needs: ['ffmpeg', 'ffprobe'], heavy: true, expand: 2.5,
    options: [txt('title', 'Titre', { maxLength: 120, default: '' }),
      sel('original', 'Si la vidéo est déjà compatible', [{ value: 'move', label: 'Déplacer le fichier de l\'ASUS (aucun transfert, le fichier d\'origine disparaît de son dossier)' }, { value: 'copy', label: 'Garder l\'original (copie : transfert complet)' }], 'move'),
      sel('maxHeight', 'Hauteur max (réduit seulement si plus grande)', [{ value: '0', label: 'Inchangée' }, { value: '1080', label: '1080p' }, { value: '720', label: '720p' }, { value: '480', label: '480p' }], '0'),
      num('audioTrack', 'Piste audio (0 = première)', 0, 20, 0), num('burnSub', 'Incruster les sous-titres de la piste n° (−1 = non ; force un réencodage)', -1, 20, -1),
      { key: 'hls', label: 'Préparer aussi un flux HLS (segments .ts, en plus du MP4 ; ajoute environ 100 % d\'espace sur l\'ASUS ; MP4/H.264 seulement)', type: 'bool', default: false },
      { key: 'extractSubs', label: 'Extraire les sous-titres texte en WebVTT (ASS/SRT → WebVTT, mise en forme ASS perdue)', type: 'bool', default: true }, sel('preset', 'Vitesse de réencodage (si nécessaire)', [{ value: 'veryfast', label: 'Rapide' }, { value: 'faster', label: 'Équilibrée' }, { value: 'medium', label: 'Qualité' }], 'veryfast'), num('crf', 'Qualité du réencodage (18 = haute, 28 = légère)', 16, 30, 23),
      sel('visibility', 'Accès', [{ value: 'public', label: 'Public (toute personne ayant le lien)' }, { value: 'private', label: 'Privé (connexion requise)' }], 'public')],
    async run(ctx) { return ingestFile(ctx, ctx.inputs[0], ctx.opts); },
    after: (a) => afterIngest(a) },
];
export async function ingestFile(ctx, f, o) {
      ctx.report('Analyse de la vidéo…'); const p = await probe(ctx, f.path); const pl = plan(p, f, o); const id = newVideoId(); ctx.meta.videoId = id; ctx.meta.keepEmpty = true;
      const title = o.title.trim() || f.base.replace(/[._]+/g, ' ').slice(0, 120); const out = (n) => path.join(ctx.outDir, n); const file = `video.${pl.ext}`; let size = 0;
      ctx.report(pl.mode === 'copy' ? 'Vidéo compatible : conservée telle quelle' : pl.mode === 'remux' ? 'Changement de conteneur sans réencodage…' : 'Réencodage H.264 (long sur un petit processeur)…');
      const a = p.audio[Math.min(o.audioTrack, Math.max(0, p.audio.length - 1))]; const amap = a ? ['-map', `0:a:${a.i}`] : [];
      if (pl.mode === 'copy' && f.fromStore && o.original === 'move') { ctx.meta.adopt = { ext: pl.ext, from: f.storeRel }; size = f.size; }
      else if (pl.mode === 'copy') { fs.copyFileSync(f.path, out(file)); size = sizeOf(out(file)); }
      else if (pl.mode === 'remux') await ff(ctx, f, ['-map', '0:v:0', ...amap, '-c:v', 'copy', ...(pl.audioTranscode ? ['-c:a', 'aac', '-b:a', '160k', '-ac', '2'] : ['-c:a', 'copy']), '-sn', '-dn', ...(pl.ext === 'mp4' ? ['-movflags', '+faststart'] : [])], out(file), 'Conversion du conteneur', { duration: p.duration });
      else {
        const src = path.join(ctx.workDir, 'src.bin'); try { fs.linkSync(f.path, src); } catch { fs.copyFileSync(f.path, src); }
        if (o.burnSub >= 0 && !p.subs[o.burnSub]) fail('Cette piste de sous-titres n\'existe pas.');
        const imgSub = o.burnSub >= 0 && IMAGE_SUBS.has(p.subs[o.burnSub].codec);   // PGS/VobSub : incrustation par superposition (overlay), pas par le filtre texte
        const scaleF = o.maxHeight !== '0' ? [`scale=-2:'min(${o.maxHeight},ih)'`] : [];
        const vf = [...(o.burnSub >= 0 && !imgSub ? [`subtitles=filename=${src.replace(/[\\:']/g, '\\$&')}:si=${o.burnSub}`] : []), ...scaleF, 'format=yuv420p'];
        const vArgs = imgSub ? ['-filter_complex', `[0:v:0][0:s:${o.burnSub}]overlay=eof_action=pass,${[...scaleF, 'format=yuv420p'].join(',')}[v]`, '-map', '[v]'] : ['-map', '0:v:0', '-vf', vf.join(',')];
        await ff(ctx, f, [...vArgs, ...amap, '-c:v', 'libx264', '-preset', o.preset, '-crf', String(o.crf), '-profile:v', 'high', '-level', '4.1', ...(a ? ['-c:a', 'aac', '-b:a', '160k', '-ac', '2'] : []), '-sn', '-dn', '-movflags', '+faststart'], out(file), 'Réencodage', { duration: p.duration }); size = sizeOf(out(file));
      }
      // affiche
      const at = Math.max(0.5, Math.min(10, p.duration * 0.1)); const pr = await ctx.exec('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-ss', String(at), '-i', f.path, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', out('poster.jpg')], { timeoutMs: 120_000 });
      const hasPoster = pr.code === 0 && sizeOf(out('poster.jpg')) > 0;
      // HLS (facultatif) : découpage SANS réencodage du MP4 H.264/AAC en segments de 6 s
      let hls = false;
      if (o.hls) {
        if (pl.ext !== 'mp4') ctx.report('HLS ignoré : seulement pour les MP4 H.264.');
        else { ctx.report('Préparation du flux HLS…'); const hd = out('hls'); fs.mkdirSync(hd, { recursive: true }); const hsrc = fs.existsSync(out(file)) ? out(file) : f.path;
          const hr = await ctx.exec('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-i', hsrc, '-map', '0:v:0', ...amap, '-c', 'copy', '-sn', '-dn', '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_segment_type', 'mpegts', '-hls_flags', 'independent_segments', '-hls_segment_filename', path.join(hd, 's%05d.ts'), path.join(hd, 'index.m3u8')], { timeoutMs: 3_600_000 });
          hls = hr.code === 0 && fs.existsSync(path.join(hd, 'index.m3u8')); if (!hls) { fs.rmSync(hd, { recursive: true, force: true }); ctx.report('HLS impossible pour cette vidéo (le MP4 reste disponible).'); } }
      }
      // sous-titres texte → WebVTT
      const subs = []; const notes = [];
      if (o.extractSubs) for (const s of p.subs) {
        if (IMAGE_SUBS.has(s.codec)) { notes.push(`sous-titres image (${s.codec}${s.lang ? `, ${s.lang}` : ''}) ignorés : incrustation requise`); continue; } if (!TEXT_SUBS.has(s.codec)) continue; if (subs.length >= 12) break;
        const n = vttName(s.i, s.lang); const r = await ctx.exec('ffmpeg', ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-i', f.path, '-map', `0:s:${s.i}`, '-c:s', 'webvtt', out(n)], { timeoutMs: 120_000 });
        if (r.code === 0 && sizeOf(out(n)) > 0) subs.push({ file: n, lang: s.lang || 'und', label: s.title || (s.lang ? s.lang.toUpperCase() : `Piste ${s.i + 1}`), default: s.def });
      }
      const entry = { id, title, created: Date.now(), duration: Math.round(p.duration * 10) / 10, width: p.height && pl.mode === 'transcode' && o.maxHeight !== '0' ? Math.round(p.width * Math.min(1, Number(o.maxHeight) / p.height) / 2) * 2 : p.width, height: pl.mode === 'transcode' && o.maxHeight !== '0' ? Math.min(p.height, Number(o.maxHeight)) : p.height,
        file, ext: pl.ext, mime: pl.ext === 'webm' ? 'video/webm' : 'video/mp4', size, poster: hasPoster ? 'poster.jpg' : null, subs, visibility: o.visibility, hls, views: 0, player: { color: 'f5b301', autoplay: false, loop: false, muted: false, controls: true }, source: { name: f.name.slice(0, 160), mode: pl.mode, reasons: pl.reasons, vcodec: p.vcodec, acodec: a?.codec ?? null, notes } };
      fs.writeFileSync(out('meta.json'), JSON.stringify(entry, null, 1)); ctx.meta.entry = entry;
      ctx.item({ name: title, status: 'ok', inSize: f.size, outSize: size, note: `${pl.mode === 'copy' ? 'compatible : conservée' : pl.mode === 'remux' ? 'conteneur converti (sans perte)' : 'réencodée en H.264'}${pl.reasons.length ? ` — ${pl.reasons.join(' ; ')}` : ''}${notes.length ? ` — ${notes.join(' ; ')}` : ''}` });
      ctx.report(`Vidéo prête : ${title}`);
}
export async function afterIngest({ job, store, meta }) {
      const id = meta.videoId; const dir = `saved/videos/${id}`; await store.op('rename', { items: [{ from: job.resultDir, to: dir }] });
      if (meta.adopt) await store.op('rename', { items: [{ from: meta.adopt.from, to: `${dir}/video.${meta.adopt.ext}` }] });
      job.resultDir = dir; job.files = job.files.map(f => ({ ...f, rel: `${dir}/${f.name}` })); await library.current?.add(meta.entry);
}
export { have, run };
