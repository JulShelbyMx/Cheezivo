// src/commands/utilities/download.js — /download : YouTube, Twitch (VOD, clips), TikTok (sans filigrane quand c'est possible), Instagram, X/Twitter, Reddit, Vimeo, SoundCloud…
// Oracle d'abord ; si la VM n'a plus la place, le téléchargement se fait automatiquement sur le serveur ASUS.
import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } from 'discord.js';
import { err, makeEmbed, Colors } from '../../utils/index.js';
import { tFor } from '../../utils/lang.js';
import { isOwner } from '../../utils/permissions.js';
import { humanBytes } from '../../handlers/storage.js';
import { downloadMedia, probeUrl } from '../../handlers/mediaJobs.js';
import { asusEnabled, asusConfig } from '../../handlers/remoteStorage.js';
import { detectPlatform, probe, MODES, QUALITIES, VIDEO_FORMATS, AUDIO_FORMATS, IMAGE_FORMATS } from '../../../services/common/media.js';
import { assertPublicUrl } from '../../../services/common/net.js';

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const bar = (p) => `${'▰'.repeat(Math.round(p * 12))}${'▱'.repeat(12 - Math.round(p * 12))}`;
const BYTES_PER_SEC = { best: 1.5e6, 2160: 3.0e6, 1440: 1.5e6, 1080: 0.9e6, 720: 0.5e6, 480: 0.25e6, 360: 0.15e6, 240: 0.1e6, 144: 0.06e6 };

/** Estimation grossière (pour choisir Oracle ou ASUS). 0 = inconnue. */
export function estimateSize(info, spec) {
  if (info?.filesize) return info.filesize;
  const dur = info?.duration || 0; if (!dur) return 0;
  if (spec.mode === 'audio') return dur * 40_000;
  if (spec.mode === 'video') return dur * (BYTES_PER_SEC[spec.quality] ?? 0.9e6);
  return 0;
}
/** Format d'un message final / d'erreur : envoie sur la réponse, sinon en MP si le jeton de la commande (15 min) a expiré. */
async function deliver(interaction, payload) {
  try { return await interaction.editReply(payload); } catch { /* jeton expiré */ }
  try { return await interaction.user.send(payload); } catch { /* MP fermés */ }
  try { return await interaction.channel?.send({ ...payload, content: `<@${interaction.user.id}>` }); } catch { return null; }
}

export default {
  data: new SlashCommandBuilder()
    .setName('download')
    .setDescription('Download a video, audio, thumbnail or clip from YouTube, Twitch, TikTok, Instagram, X, Reddit...')
    .addStringOption(o => o.setName('url').setDescription('Link of the video / post / clip / playlist').setRequired(true).setMaxLength(500))
    .addStringOption(o => o.setName('type').setDescription('What to download (default: video)').addChoices(
      { name: '🎬 Video', value: 'video' }, { name: '🎵 Audio only', value: 'audio' }, { name: '🖼️ Thumbnail', value: 'thumbnail' }, { name: '💬 Subtitles', value: 'subtitles' }, { name: 'ℹ️ Metadata (.info.json)', value: 'info' }))
    .addStringOption(o => o.setName('quality').setDescription('Max video quality (default: 1080)').addChoices(...QUALITIES.map(q => ({ name: q === 'best' ? 'Best available' : `${q}p`, value: q }))))
    .addStringOption(o => o.setName('format').setDescription('File format (default: mp4 / mp3 / jpg)').addChoices(...[...VIDEO_FORMATS, ...AUDIO_FORMATS, ...IMAGE_FORMATS].map(f => ({ name: f, value: f }))))
    .addBooleanOption(o => o.setName('playlist').setDescription('Download the whole playlist / profile page (default: no)'))
    .addStringOption(o => o.setName('where').setDescription('Where to store it (default: automatic — VM first, ASUS if the VM is full)').addChoices(
      { name: '🤖 Automatic', value: 'auto' }, { name: '☁️ Oracle (the VM)', value: 'oracle' }, { name: '🖥️ ASUS server', value: 'asus' }))
    .addStringOption(o => o.setName('clip_start').setDescription('Cut: start time, e.g. 1:30 or 00:01:30').setMaxLength(12))
    .addStringOption(o => o.setName('clip_end').setDescription('Cut: end time, e.g. 2:45').setMaxLength(12)),

  async execute(interaction) {
    const T = await tFor(interaction);
    await interaction.deferReply();
    const o = interaction.options;
    const mode = o.getString('type') ?? 'video';
    const fmtIn = o.getString('format');
    let quality = o.getString('quality') ?? '1080'; let format = fmtIn;
    // cohérence type ↔ format : un format audio implique « audio », un format image implique « miniature »
    let eMode = mode;
    if (fmtIn && AUDIO_FORMATS.includes(fmtIn) && mode === 'video') eMode = 'audio';
    if (fmtIn && IMAGE_FORMATS.includes(fmtIn) && mode === 'video') eMode = 'thumbnail';
    if (!MODES.includes(eMode)) eMode = 'video';
    if (eMode === 'video' && format && !VIDEO_FORMATS.includes(format)) format = null;
    if (eMode === 'audio' && format && !AUDIO_FORMATS.includes(format)) format = null;
    if (eMode === 'thumbnail' && format && !IMAGE_FORMATS.includes(format)) format = null;
    let where = o.getString('where') ?? 'auto';
    if (where === 'asus' && !isOwner(interaction.user.id)) return interaction.editReply({ embeds: [err(T('dl_denied_asus'))] });
    if (where === 'asus' && !asusEnabled()) return interaction.editReply({ embeds: [err(T('as_not_configured'))] });

    const rawUrl = o.getString('url').trim();
    let url; try { url = await assertPublicUrl(rawUrl); } catch (e) { return interaction.editReply({ embeds: [err(T(`dl_e_${e.message}`))] }); }
    const plat = detectPlatform(url);
    await interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('dl_probing', { platform: plat.name }) })] });

    // Miniature YouTube : le CDN d'images est public (directs et vidéos à limite d'âge compris) → pas besoin de lire la vidéo avant.
    const thumbOnly = eMode === 'thumbnail' && plat.id === 'youtube';
    const info = thumbOnly ? { ok: false, errCode: 'unsupported' } : await probeUrl(url, plat);
    if (!info.ok && !['unsupported', 'tools'].includes(info.errCode ?? '')) return interaction.editReply({ embeds: [err(T(`dl_e_${info.errCode ?? 'unknown'}`))] });   // « unsupported » : on laisse yt-dlp essayer quand même
    if (info.ok && info.isLive && eMode !== 'thumbnail') return interaction.editReply({ embeds: [err(T('dl_live_refused'))] });
    const playlist = !!o.getBoolean('playlist');
    const spec = { url, mode: eMode, quality, format, playlist, maxItems: playlist ? Math.max(1, parseInt(process.env.YOUTUBE_PLAYLIST_MAX_ITEMS ?? '100', 10)) : 0,
      clip: (o.getString('clip_start') || o.getString('clip_end')) ? { start: o.getString('clip_start') ?? '', end: o.getString('clip_end') ?? '' } : undefined };
    const title = clip(info.ok && info.title ? info.title : url, 120);
    const est = playlist ? 0 : estimateSize(info, spec);

    const ctl = new AbortController(); const id = interaction.id;
    const row = (disabled = false) => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`dl_cancel_${id}`).setLabel(T('dl_btn_cancel')).setStyle(ButtonStyle.Secondary).setDisabled(disabled));
    const msg = await interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('dl_starting', { title, where: T(where === 'asus' ? 'dl_where_asus' : 'dl_where_oracle') }) })], components: [row()] });
    const collector = msg.createMessageComponentCollector?.({ componentType: ComponentType.Button, time: 14 * 60_000, filter: i => i.customId === `dl_cancel_${id}` && i.user.id === interaction.user.id });
    collector?.on('collect', async (i) => { ctl.abort(); await i.update({ components: [row(true)] }).catch(() => {}); });
    let lastEdit = 0;
    const onProgress = (p) => {
      if (Date.now() - lastEdit < 8000) return; lastEdit = Date.now();
      const pct = p.percent == null ? 0 : Math.round(p.percent);
      interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('dl_progress', { title, bar: bar(pct / 100), pct, got: humanBytes(p.downloaded ?? 0), total: p.total ? humanBytes(p.total) : '', where: p.where === 'asus' ? T('dl_where_asus') : T('dl_where_oracle') }) })], components: [row()] }).catch(() => {});
    };
    let r;
    try { r = await downloadMedia({ spec, label: title, destination: where, estBytes: est, onProgress, signal: ctl.signal }); }
    catch (e) { console.error('[Download]', e); r = { ok: false, files: [], errCode: 'unknown' }; }
    collector?.stop();
    if (!r.ok) {
      const detail = r.errCode === 'unknown' && r.detail ? `\n\`${clip(r.detail, 200)}\`` : '';
      return deliver(interaction, { embeds: [err(`${T('dl_title_fail')}\n${T(`dl_e_${r.errCode}`) ?? ''}${detail}`)], components: [] });
    }
    const total = r.files.reduce((s, f) => s + f.size, 0);
    const lines = r.files.slice(0, 8).map(f => `• \`${clip(f.rel ?? f.name, 70)}\` — ${humanBytes(f.size)}`); if (r.files.length > 8) lines.push(T('dl_and_more', { n: r.files.length - 8 }));
    const web = asusConfig().webUrl;
    const how = r.where === 'asus' ? (web ? T('dl_how_asus_web', { url: web }) : T('dl_how_asus')) : T('dl_how_oracle');
    return deliver(interaction, { embeds: [makeEmbed({ color: Colors.success, title: T('dl_done_title'), description: `**${title}**\n${lines.join('\n')}`, fields: [
      { name: T('dl_size'), value: humanBytes(total), inline: true }, { name: T('dl_stored'), value: r.where === 'asus' ? T(r.overflow ? 'dl_where_asus_overflow' : 'dl_where_asus') : T('dl_where_oracle'), inline: true }, { name: '​', value: how, inline: false }] })], components: [] });
  },
};
