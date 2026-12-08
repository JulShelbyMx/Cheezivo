// services/tools/util-tools.js — petits outils : QR code, création de fichier texte, empreintes SHA-256.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { fail, sel, txt, num, must } from './registry.js';
import { safeName } from '../common/safe.js';
import { planRename, normalizeRules } from './rename.js';

export const TEXT_EXT = ['txt', 'md', 'csv', 'json', 'html', 'xml', 'yaml', 'css', 'js', 'log', 'ini'];
export const utilTools = [
  { id: 'qr-code', cat: 'creator', icon: '▦', name: 'Générateur de QR code', desc: 'Texte, lien, Wi-Fi… → image PNG ou SVG.', accepts: [], min: 0, max: 0, needs: ['qrencode'], noUpload: true, options: [
      { key: 'text', label: 'Contenu (lien, texte, WIFI:T:WPA;S:nom;P:mdp;;)', type: 'text', maxLength: 1500, multiline: true, default: '' }, sel('format', 'Format', [{ value: 'png', label: 'PNG' }, { value: 'svg', label: 'SVG (vectoriel)' }], 'png'),
      sel('size', 'Taille', [{ value: '6', label: 'Moyenne' }, { value: '10', label: 'Grande' }, { value: '16', label: 'Très grande' }], '10'), sel('level', 'Correction d\'erreur', [{ value: 'M', label: 'Moyenne' }, { value: 'L', label: 'Faible (plus simple)' }, { value: 'Q', label: 'Haute' }, { value: 'H', label: 'Maximale' }], 'M')],
    async run(ctx) { if (!ctx.opts.text.trim()) fail('Écris le contenu du QR code.'); const o = path.join(ctx.outDir, `qr.${ctx.opts.format}`); await must(ctx, 'qrencode', ['-o', o, '-t', ctx.opts.format === 'svg' ? 'SVG' : 'PNG', '-s', ctx.opts.size, '-l', ctx.opts.level, '-m', '2', '--', ctx.opts.text], 'Le QR code'); ctx.item({ name: `qr.${ctx.opts.format}`, status: 'ok', outSize: fs.statSync(o).size }); ctx.report('QR code créé'); } },
  { id: 'file-create', cat: 'creator', icon: '📝', name: 'Créer un fichier texte', desc: 'TXT, Markdown, CSV, JSON, HTML, XML, YAML… (2 Mo max).', accepts: [], min: 0, max: 0, needs: [], noUpload: true, options: [
      txt('name', 'Nom du fichier (sans extension)', { maxLength: 80, default: 'nouveau', pattern: /^[\w .()\-]{1,80}$/ }), sel('ext', 'Type', TEXT_EXT, 'txt'), { key: 'content', label: 'Contenu', type: 'text', maxLength: 2 * 1024 * 1024, multiline: true, default: '' }],
    async run(ctx) { const n = `${safeName(ctx.opts.name || 'nouveau')}.${ctx.opts.ext}`; fs.writeFileSync(path.join(ctx.outDir, n), ctx.opts.content, { mode: 0o644 }); ctx.item({ name: n, status: 'ok', outSize: Buffer.byteLength(ctx.opts.content) }); ctx.report('Fichier créé'); } },
  { id: 'rename-bulk', cat: 'creator', icon: '🏷️', name: 'Renommer en masse', desc: 'Remplacer, nettoyer, changer la casse, préfixe/suffixe, numérotation, extension. Les originaux ne sont pas modifiés : tu récupères des copies renommées (pour renommer EN PLACE sur l\'ASUS, utilise l\'onglet Fichiers).', accepts: ['*'], min: 1, max: 500, needs: [], options: [
      txt('find', 'Texte à remplacer (facultatif)', { maxLength: 100 }), txt('replace', 'Remplacer par', { maxLength: 100 }), { key: 'regex', label: 'Expression régulière (avancé)', type: 'bool', default: false }, { key: 'caseSensitive', label: 'Respecter majuscules/minuscules', type: 'bool', default: true },
      { key: 'clean', label: 'Nettoyer (sans accents ni caractères spéciaux, espaces → _)', type: 'bool', default: false },
      sel('caseMode', 'Casse', [{ value: 'none', label: 'Inchangée' }, { value: 'lower', label: 'minuscules' }, { value: 'upper', label: 'MAJUSCULES' }, { value: 'title', label: 'Première Lettre En Majuscule' }, { value: 'kebab', label: 'mots-séparés-par-des-tirets' }, { value: 'snake', label: 'mots_séparés_par_des_tirets_bas' }], 'none'),
      txt('prefix', 'Préfixe', { maxLength: 60 }), txt('suffix', 'Suffixe', { maxLength: 60 }),
      { key: 'numbering', label: 'Numéroter (001, 002…)', type: 'bool', default: false }, num('start', 'Numéro de départ', 0, 1000000, 1), num('pad', 'Nombre de chiffres', 1, 8, 3),
      sel('numPos', 'Place du numéro', [{ value: 'suffix', label: 'Après le nom' }, { value: 'prefix', label: 'Avant le nom' }, { value: 'replace', label: 'Remplace le nom' }], 'suffix'),
      sel('ext', 'Extension', [{ value: 'keep', label: 'Inchangée' }, { value: 'lower', label: 'en minuscules' }, { value: 'upper', label: 'EN MAJUSCULES' }, { value: 'remove', label: 'Supprimée' }], 'keep')],
    async run(ctx) {
      const o = ctx.opts; const rules = normalizeRules({ find: o.find, replace: o.replace, regex: o.regex, caseSensitive: o.caseSensitive, clean: o.clean, caseMode: o.caseMode, prefix: o.prefix, suffix: o.suffix, ext: o.ext, number: { enabled: o.numbering, start: o.start, pad: o.pad, position: o.numPos } });
      const plan = planRename(ctx.inputs.map(f => ({ name: f.name, type: 'file' })), rules); const bad = plan.filter(x => x.error); if (bad.length) fail(`Renommage impossible : « ${bad[0].from} » → « ${bad[0].to} » (${bad[0].error}). Corrige les règles.`);
      ctx.inputs.forEach((f, i) => { fs.copyFileSync(f.path, path.join(ctx.outDir, plan[i].to), fs.constants.COPYFILE_EXCL); ctx.item({ name: `${f.name} → ${plan[i].to}`, status: 'ok', inSize: f.size, outSize: f.size }); }); ctx.report(100);
    } },
  { id: 'hash-files', cat: 'creator', icon: '🔑', name: 'Empreintes SHA-256', desc: 'Calcule et vérifie l\'intégrité de fichiers (liste au format sha256sum).', accepts: ['*'], min: 1, max: 500, needs: [], options: [],
    async run(ctx) { const lines = []; for (const f of ctx.inputs) { const h = crypto.createHash('sha256'); await pipeline(fs.createReadStream(f.path), h); lines.push(`${h.digest('hex')}  ${f.name}`); ctx.item({ name: f.name, status: 'ok', inSize: f.size, note: lines.at(-1).slice(0, 16) + '…' }); } fs.writeFileSync(path.join(ctx.outDir, 'sha256sums.txt'), lines.join('\n') + '\n'); ctx.report(`${lines.length} empreinte(s)`); } },
];
