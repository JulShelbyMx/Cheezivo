// services/tools/formats.js — détection du VRAI format (octets magiques, pas seulement l'extension) et matrice de conversions RÉELLEMENT possibles.
// Principe : on ne propose une conversion que si (1) elle existe vraiment et (2) le programme nécessaire est installé sur le serveur.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { have } from './exec.js';

export const LABEL = { jpg: 'JPG', png: 'PNG', webp: 'WebP', gif: 'GIF', bmp: 'BMP', tiff: 'TIFF', avif: 'AVIF', heic: 'HEIC', pdf: 'PDF', doc: 'Word (.doc)', docx: 'Word (.docx)', odt: 'OpenDocument texte', rtf: 'RTF', txt: 'Texte (.txt)', md: 'Markdown (texte brut)', html: 'HTML',
  xls: 'Excel (.xls)', xlsx: 'Excel (.xlsx)', ods: 'OpenDocument tableur', csv: 'CSV', ppt: 'PowerPoint (.ppt)', pptx: 'PowerPoint (.pptx)', odp: 'OpenDocument présentation', mp3: 'MP3', wav: 'WAV', flac: 'FLAC', aac: 'AAC', m4a: 'M4A', opus: 'Opus', ogg: 'OGG',
  mp4: 'MP4', mkv: 'MKV', mov: 'MOV', webm: 'WebM', avi: 'AVI', zip: 'ZIP', '7z': '7Z', rar: 'RAR', tar: 'TAR', 'tar.gz': 'TAR.GZ', 'tar.xz': 'TAR.XZ', 'tar.bz2': 'TAR.BZ2', gz: 'GZ', xz: 'XZ', bz2: 'BZ2', json: 'JSON', xml: 'XML', yaml: 'YAML', css: 'CSS', js: 'JavaScript' };
export const KIND_OF = {
  image: ['jpg', 'png', 'webp', 'gif', 'bmp', 'tiff', 'avif', 'heic'], pdf: ['pdf'], doc: ['doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'html'], sheet: ['xls', 'xlsx', 'ods', 'csv'], slides: ['ppt', 'pptx', 'odp'],
  audio: ['mp3', 'wav', 'flac', 'aac', 'm4a', 'opus', 'ogg'], video: ['mp4', 'mkv', 'mov', 'webm', 'avi'], archive: ['zip', '7z', 'rar', 'tar', 'tar.gz', 'tar.xz', 'tar.bz2', 'gz', 'xz', 'bz2'], text: ['json', 'xml', 'yaml', 'css', 'js'],
};
const kindOfFormat = (f) => Object.entries(KIND_OF).find(([, l]) => l.includes(f))?.[0] ?? 'other';
const EXT_ALIAS = { jpeg: 'jpg', jpe: 'jpg', tif: 'tiff', heif: 'heic', htm: 'html', yml: 'yaml', tgz: 'tar.gz', txz: 'tar.xz', tbz2: 'tar.bz2', tbz: 'tar.bz2', markdown: 'md', mpeg: 'mp4' };
const NAME_EXT = (name) => { const n = String(name).toLowerCase(); const m = /\.(tar\.(?:gz|xz|bz2))$/.exec(n); if (m) return m[1]; const e = /\.([a-z0-9]+)$/.exec(n)?.[1] ?? ''; return EXT_ALIAS[e] ?? e; };
const ZIP_BASED = ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'];
const TEXTLIKE = ['txt', 'md', 'csv', 'html', 'json', 'xml', 'yaml', 'css', 'js', 'rtf'];

/** Lit l'en-tête du fichier et retourne { format, kind, ext, mismatch }. `ext` est l'extension d'après le nom. */
export function sniff(filePath, name) {
  const ext = NAME_EXT(name); let head = Buffer.alloc(0), tar = Buffer.alloc(0);
  try { const fd = fs.openSync(filePath, 'r'); try { head = Buffer.alloc(4096); head = head.subarray(0, fs.readSync(fd, head, 0, 4096, 0)); const t = Buffer.alloc(8); if (fs.readSync(fd, t, 0, 8, 257) >= 5) tar = t; } finally { fs.closeSync(fd); } } catch { /* illisible */ }
  const s = (a, b) => head.subarray(a, b).toString('latin1'); const hex = (n) => head.subarray(0, n).toString('hex');
  let fmt = null;
  if (s(0, 5) === '%PDF-' || head.includes('%PDF-')) fmt = 'pdf';
  else if (hex(8) === '89504e470d0a1a0a') fmt = 'png'; else if (hex(3) === 'ffd8ff') fmt = 'jpg'; else if (s(0, 4) === 'GIF8') fmt = 'gif'; else if (s(0, 2) === 'BM' && head.length > 14) fmt = 'bmp';
  else if (['49492a00', '4d4d002a'].includes(hex(4))) fmt = 'tiff'; else if (s(0, 4) === 'RIFF' && s(8, 12) === 'WEBP') fmt = 'webp'; else if (s(0, 4) === 'RIFF' && s(8, 12) === 'WAVE') fmt = 'wav'; else if (s(0, 4) === 'RIFF' && s(8, 11) === 'AVI') fmt = 'avi';
  else if (s(4, 8) === 'ftyp') { const b = s(8, 12); fmt = ['heic', 'heix', 'hevc', 'mif1', 'msf1'].includes(b) ? 'heic' : ['avif', 'avis'].includes(b) ? 'avif' : b === 'qt  ' ? 'mov' : (b === 'M4A ' || b === 'M4B ') ? 'm4a' : 'mp4'; }
  else if (hex(4) === '1a45dfa3') fmt = head.subarray(0, 64).includes('webm') ? 'webm' : 'mkv';
  else if (s(0, 3) === 'ID3' || ['fffb', 'fff3', 'fff2'].includes(hex(2))) fmt = 'mp3'; else if (['fff1', 'fff9'].includes(hex(2))) fmt = 'aac'; else if (s(0, 4) === 'fLaC') fmt = 'flac';
  else if (s(0, 4) === 'OggS') fmt = head.subarray(0, 128).includes('OpusHead') ? 'opus' : 'ogg';
  else if (hex(6) === '377abcaf271c') fmt = '7z'; else if (s(0, 4) === 'Rar!') fmt = 'rar'; else if (hex(2) === '1f8b') fmt = /(\.tar\.gz|\.tgz)$/i.test(name) ? 'tar.gz' : 'gz'; else if (s(0, 3) === 'BZh') fmt = /\.(tar\.bz2|tbz2?)$/i.test(name) ? 'tar.bz2' : 'bz2'; else if (hex(6) === 'fd377a585a00') fmt = /(\.tar\.xz|\.txz)$/i.test(name) ? 'tar.xz' : 'xz';
  else if (s(0, 4) === 'PK\x03\x04' || s(0, 4) === 'PK\x05\x06') fmt = ZIP_BASED.includes(ext) ? ext : 'zip';
  else if (hex(8) === 'd0cf11e0a1b11ae1') fmt = ['doc', 'xls', 'ppt'].includes(ext) ? ext : 'doc';
  else if (tar.length >= 5 && tar.subarray(0, 5).toString() === 'ustar') fmt = 'tar';
  else if (s(0, 5) === '{\\rtf') fmt = 'rtf';
  else if (TEXTLIKE.includes(ext) && !head.includes(0)) fmt = ext;
  else if (['json', 'xml', 'yaml', 'css', 'js'].includes(ext) && !head.includes(0)) fmt = ext;
  const format = fmt ?? 'unknown'; return { format, ext, kind: kindOfFormat(format), mismatch: !!fmt && ext !== fmt && !(ext === 'jpg' && fmt === 'jpg') && !(fmt === 'zip' && ZIP_BASED.includes(ext)) && !(fmt === 'mp4' && ['m4v', 'mov', '3gp'].includes(ext)) };
}

// ── Capacités réelles du serveur (mises en cache) ──
let caps = null;
export function capabilities({ refresh = false } = {}) {
  if (caps && !refresh) return caps;
  const run = (c, a) => { const r = spawnSync(c, a, { encoding: 'utf8', timeout: 8000 }); return r.status === 0 ? r.stdout : ''; };
  const im = have('convert') ? run('convert', ['-list', 'format']) : ''; const imMode = (n) => new RegExp(`^\\s*${n}\\*?\\s+\\S+\\s+(\\S+)`, 'm').exec(im)?.[1] ?? '';
  const enc = have('ffmpeg') ? run('ffmpeg', ['-hide_banner', '-encoders']) : '';
  caps = { office: have('soffice'), ffmpeg: have('ffmpeg') && have('ffprobe'), magick: have('convert'), sevenz: have('7z'), gs: have('gs'), qpdf: have('qpdf'), pdftoppm: have('pdftoppm'), pdftotext: have('pdftotext'), img2pdf: have('img2pdf'), qrencode: have('qrencode'), zip: have('zip'),
    heifConvert: have('heif-convert'), heicRead: /r/.test(imMode('HEIC')), avifRead: /r/.test(imMode('AVIF')), avifWrite: /w/.test(imMode('AVIF')), webpWrite: /w/.test(imMode('WEBP')), vorbis: /libvorbis/.test(enc), opus: /libopus/.test(enc), mp3: /libmp3lame/.test(enc), x264: /libx264/.test(enc), vp9: /libvpx-vp9/.test(enc) };
  return caps;
}

const only = (l, cond) => (cond ? l : []);
/** Conversions possibles depuis `format` → liste de formats cibles (déjà filtrée selon les programmes installés). */
export function targetsFor(format, c = capabilities()) {
  const img = ['jpg', 'png', 'webp', 'gif', 'bmp', 'tiff', ...only(['avif'], c.avifWrite)].filter(t => t !== 'webp' || c.webpWrite !== false);
  const kind = kindOfFormat(format); let t = [];
  if (kind === 'image') t = c.magick && (format !== 'heic' || c.heicRead || c.heifConvert) && (format !== 'avif' || c.avifRead) ? [...img.filter(x => x !== format), ...only(['pdf'], c.img2pdf)] : [];
  else if (format === 'pdf') t = [...only(['png', 'jpg'], c.pdftoppm && c.qpdf), ...only(['txt'], c.pdftotext)];
  else if (kind === 'doc') t = c.office ? ['pdf', 'docx', 'odt', 'rtf', 'txt', 'html'].filter(x => x !== format && !(format === 'md' && x === 'txt')) : [];
  else if (kind === 'sheet') t = c.office ? ['pdf', 'xlsx', 'ods', 'csv'].filter(x => x !== format) : [];
  else if (kind === 'slides') t = c.office ? ['pdf', 'pptx', 'odp'].filter(x => x !== format) : [];
  else if (kind === 'audio') t = c.ffmpeg ? ['mp3', 'wav', 'flac', 'aac', 'm4a', ...only(['opus'], c.opus), ...only(['ogg'], c.vorbis || c.opus)].filter(x => x !== format && !(x === 'mp3' && !c.mp3)) : [];
  else if (kind === 'video') t = c.ffmpeg ? [...['mp4', 'mkv', 'mov', 'avi', ...only(['webm'], c.vp9)].filter(x => x !== format), 'gif', ...['mp3', 'm4a', 'wav', 'flac', ...only(['opus'], c.opus)].map(x => `audio:${x}`)] : [];
  else if (kind === 'archive') t = c.sevenz ? ['zip', '7z', 'tar', 'tar.gz', 'tar.xz', 'tar.bz2'].filter(x => x !== format) : (c.zip ? ['zip', 'tar.gz', 'tar.xz', 'tar.bz2'].filter(x => x !== format) : []);
  return t;
}
export const targetLabel = (t) => (t.startsWith('audio:') ? `Audio ${LABEL[t.slice(6)] ?? t.slice(6)}` : (LABEL[t] ?? t.toUpperCase()));
/** Formats DÉJÀ compressés : inutile de recompresser (le gain serait nul ou négatif). */
export const ALREADY_COMPRESSED = new Set(['zip', '7z', 'rar', 'gz', 'xz', 'bz2', 'tar.gz', 'tar.xz', 'tar.bz2', 'docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp', 'avif', 'heic']);
