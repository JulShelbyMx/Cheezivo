// src/commands/utilities/upload.js
// ─────────────────────────────────────────────────
// /upload youtube — publie sur TA chaîne YouTube un fichier vidéo qui est sur la VM (jamais besoin de le télécharger
// sur ton téléphone). Réservé au propriétaire du bot. Voir deploy/YOUTUBE-UPLOAD.md pour la configuration.
//   /upload youtube   publier (récapitulatif + confirmation avant l'envoi)
//   /upload check     vérifier la connexion à YouTube
//   /upload status    avancement de l'envoi en cours
//   /upload cancel    annuler l'envoi en cours
// ─────────────────────────────────────────────────
import path from 'node:path';
import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType, ModalBuilder, TextInputBuilder, TextInputStyle } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { humanBytes } from '../../handlers/storage.js';
import { indexEntries, findEntry, safeResolve, ROOTS } from '../../handlers/fileServer.js';
import {
  ytConfigured, YtError, CATEGORIES, VIDEO_MIME, MAX_DURATION_S, buildMetadata, parseSchedule, uploadVideo, setThumbnail, addToPlaylist,
  listPlaylists, channelInfo, probeDuration, tokenDaysLeft, startOAuth, finishOAuth,
} from '../../handlers/youtubeUpload.js';
import { isOwner } from '../../utils/permissions.js';
import { tFor } from '../../utils/lang.js';

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const fmtDur = (s) => `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
const bar = (p) => `${'▰'.repeat(Math.round(p * 12))}${'▱'.repeat(12 - Math.round(p * 12))}`;
const isVideo = (name) => path.extname(name).slice(1).toLowerCase() in VIDEO_MIME;

// Un seul envoi à la fois (la bande passante et le quota YouTube sont limités)
let current = null;   // { userId, name, sent, total, started, controller }

function errText(T, e) {
  if (!(e instanceof YtError)) return T('up_e_generic', { msg: clip(e?.message ?? String(e), 300) });
  const known = ['not_configured', 'auth_expired', 'auth_failed', 'quotaExceeded', 'uploadLimitExceeded', 'youtubeSignupRequired', 'forbidden', 'insufficientPermissions',
    'oauth_expired', 'oauth_bad_url', 'oauth_denied', 'oauth_state', 'invalid_title', 'invalid_description', 'invalid_tags', 'invalid_language', 'invalid_publish_at', 'invalid_recording_date', 'cancelled', 'network', 'session_expired', 'file_changed', 'file_too_big', 'empty_file', 'no_channel'];
  if (known.includes(e.code)) return T(`up_e_${e.code}`, { msg: clip(e.message, 200) });
  return T('up_e_generic', { msg: clip(`${e.code}: ${e.message}`, 300) });
}

async function deliver(interaction, payload) {
  try { return await interaction.editReply(payload); } catch { /* le jeton de la commande dure 15 min : un long envoi le dépasse */ }
  try { return await interaction.user.send(payload); } catch { /* messages privés fermés */ }
  try { return await interaction.channel?.send({ ...payload, content: `<@${interaction.user.id}>` }); } catch { return null; }
}

export default {
  data: new SlashCommandBuilder()
    .setName('upload')
    .setDescription('Publish files from the VM to your YouTube channel — owner only')

    .addSubcommand(s => s
      .setName('youtube')
      .setDescription('Publish a video from the VM on your YouTube channel')
      .addStringOption(o => o.setName('file').setDescription('Video file on the VM (type to search)').setRequired(true).setAutocomplete(true))
      .addStringOption(o => o.setName('title').setDescription('Video title (100 characters max)').setRequired(true).setMaxLength(100))
      .addStringOption(o => o.setName('description').setDescription('Description (5000 characters max; chapters = timestamps like 0:00 Intro)').setMaxLength(4000))
      .addStringOption(o => o.setName('visibility').setDescription('Who can see it (default: private)').addChoices(
        { name: '🔒 Private', value: 'private' }, { name: '🔗 Unlisted', value: 'unlisted' }, { name: '🌍 Public', value: 'public' }))
      .addStringOption(o => o.setName('schedule').setDescription('Publish later, e.g. 2026-12-25 18:30 or 25/12 18:30 (your server time zone)').setMaxLength(20))
      .addStringOption(o => o.setName('tags').setDescription('Tags separated by commas').setMaxLength(400))
      .addStringOption(o => o.setName('category').setDescription('Category (default: People & Blogs)').addChoices(...CATEGORIES.map(([v, n]) => ({ name: n, value: v }))))
      .addStringOption(o => o.setName('playlist').setDescription('Add to a playlist (type to search)').setAutocomplete(true))
      .addAttachmentOption(o => o.setName('thumbnail').setDescription('Custom thumbnail (PNG or JPG, 2 MB max; needs a verified channel)'))
      .addBooleanOption(o => o.setName('made_for_kids').setDescription('Made for kids? (default: no)'))
      .addBooleanOption(o => o.setName('notify_subscribers').setDescription('Notify your subscribers (default: yes)'))
      .addStringOption(o => o.setName('language').setDescription('Video language code, e.g. fr, en, es').setMaxLength(8))
      .addStringOption(o => o.setName('license').setDescription('License (default: standard YouTube license)').addChoices(
        { name: 'Standard YouTube license', value: 'youtube' }, { name: 'Creative Commons (reuse allowed)', value: 'creativeCommon' }))
      .addBooleanOption(o => o.setName('allow_embedding').setDescription('Allow embedding on other sites (default: yes)'))
      .addBooleanOption(o => o.setName('public_stats').setDescription('Show the like/view counts publicly (default: yes)'))
      .addBooleanOption(o => o.setName('ai_content').setDescription('Contains realistic AI-generated or altered content (default: no)'))
      .addBooleanOption(o => o.setName('paid_promotion').setDescription('Contains paid promotion (default: no)'))
      .addStringOption(o => o.setName('recording_date').setDescription('Recording date, YYYY-MM-DD').setMaxLength(10)))

    .addSubcommand(s => s.setName('check').setDescription('Check the connection to your YouTube channel'))
    .addSubcommand(s => s.setName('renew').setDescription('Renew the Google access (needed every 7 days in Google "Test" mode)'))
    .addSubcommand(s => s.setName('status').setDescription('Show the upload in progress'))
    .addSubcommand(s => s.setName('cancel').setDescription('Cancel the upload in progress')),

  async autocomplete(interaction) {
    if (!isOwner(interaction.user.id)) return interaction.respond([]);
    const f = interaction.options.getFocused(true); const q = String(f.value ?? '').toLowerCase().trim();
    try {
      if (f.name === 'playlist') {
        if (!ytConfigured()) return interaction.respond([]);
        const pls = await listPlaylists();
        return interaction.respond(pls.filter(p => !q || p.title.toLowerCase().includes(q)).slice(0, 25).map(p => ({ name: clip(`📃 ${p.title}`, 100), value: p.id })));
      }
      const out = indexEntries().filter(e => e.type === 'file' && isVideo(e.name) && (!q || e.name.toLowerCase().includes(q) || e.rel.toLowerCase().includes(q)))
        .slice(0, 25).map(e => ({ name: clip(`🎬 ${e.rootLabel} · ${e.name} (${humanBytes(e.size)})`, 100), value: e.id }));
      return interaction.respond(out);
    } catch { return interaction.respond([]); }
  },

  async execute(interaction) {
    const T = await tFor(interaction);
    if (!isOwner(interaction.user.id)) return interaction.reply({ embeds: [err(T('perm_owner_only'))], ephemeral: true });
    const sub = interaction.options.getSubcommand();
    await interaction.deferReply({ ephemeral: true });

    if (sub === 'status') {
      if (!current) return interaction.editReply({ embeds: [ok(T('up_none'))] });
      const p = current.total ? current.sent / current.total : 0;
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('up_progress', { name: clip(current.name, 80), bar: bar(p), pct: Math.round(p * 100), sent: humanBytes(current.sent), total: humanBytes(current.total) }) })] });
    }
    if (sub === 'cancel') {
      if (!current) return interaction.editReply({ embeds: [ok(T('up_none'))] });
      current.controller.abort(); return interaction.editReply({ embeds: [ok(T('up_cancelling'))] });
    }
    if (sub === 'renew') {
      let link; try { link = startOAuth(); } catch (e) { return interaction.editReply({ embeds: [err(errText(T, e))] }); }
      const id = interaction.id;
      const msg = await interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: T('up_renew_title'), description: T('up_renew_steps', { link }) })],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`ytrn_${id}`).setLabel(T('up_renew_btn')).setStyle(ButtonStyle.Primary))] });
      try {
        const click = await msg.awaitMessageComponent({ componentType: ComponentType.Button, time: 14 * 60_000, filter: i => i.user.id === interaction.user.id && i.customId === `ytrn_${id}` });
        await click.showModal(new ModalBuilder().setCustomId(`ytrnm_${id}`).setTitle(T('up_renew_modal')).addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('url').setLabel(T('up_renew_field')).setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1500).setPlaceholder('http://127.0.0.1:8085/?state=…'))));
        const sub2 = await click.awaitModalSubmit({ time: 10 * 60_000, filter: i => i.user.id === interaction.user.id && i.customId === `ytrnm_${id}` });
        await sub2.deferUpdate();
        try {
          const title = await finishOAuth(sub2.fields.getTextInputValue('url'));
          return await interaction.editReply({ embeds: [ok(title ? T('up_renew_ok', { title }) : T('up_renew_ok_nochan'))], components: [] });
        } catch (e) { return await interaction.editReply({ embeds: [err(errText(T, e))], components: [] }); }
      } catch { return interaction.editReply({ embeds: [err(T('up_timeout'))], components: [] }).catch(() => {}); }
    }
    if (!ytConfigured()) return interaction.editReply({ embeds: [err(T('up_e_not_configured'))] });

    if (sub === 'check') {
      try {
        const c = await channelInfo();
        const lines = [T('up_check_ok', { title: c.title })];
        if (c.longUploads === 'allowed') lines.push(T('up_check_long_ok'));
        else if (c.longUploads) lines.push(T('up_check_long_no'));
        const left = tokenDaysLeft(); if (left !== null) lines.push(left > 0 ? T('up_check_expiry', { days: left.toFixed(1) }) : T('up_check_expired'));
        lines.push(T('up_check_note'));
        return interaction.editReply({ embeds: [ok(lines.join('\n'))] });
      } catch (e) { return interaction.editReply({ embeds: [err(errText(T, e))] }); }
    }

    // ── /upload youtube ────────────────────────────────────────────────────────
    if (current) return interaction.editReply({ embeds: [err(T('up_busy', { name: clip(current.name, 60) }))] });
    const o = interaction.options;
    const entry = findEntry(o.getString('file'));
    if (!entry || entry.type !== 'file' || !isVideo(entry.name)) return interaction.editReply({ embeds: [err(T('up_file_notfound'))] });
    const root = ROOTS.find(r => r.key === entry.rootKey);
    const real = root && safeResolve(entry.abs, root.dir);
    if (!real) return interaction.editReply({ embeds: [err(T('up_file_notfound'))] });

    const cfg = await getGuild(interaction.guildId).catch(() => null);
    const tz = cfg?.timezone || 'UTC';
    const scheduleText = o.getString('schedule');
    let publishAt = null;
    if (scheduleText) { publishAt = parseSchedule(scheduleText, tz); if (!publishAt) return interaction.editReply({ embeds: [err(T('up_bad_schedule'))] }); }

    let meta;
    try {
      meta = buildMetadata({
        title: o.getString('title'), description: o.getString('description') ?? '', privacy: o.getString('visibility') ?? 'private', publishAt,
        tags: (o.getString('tags') ?? '').split(',').map(s => s.trim()).filter(Boolean), categoryId: o.getString('category') ?? '22',
        madeForKids: o.getBoolean('made_for_kids') ?? false, language: (o.getString('language') ?? '').trim().toLowerCase() || null, license: o.getString('license') ?? 'youtube',
        embeddable: o.getBoolean('allow_embedding') ?? true, publicStats: o.getBoolean('public_stats') ?? true, synthetic: o.getBoolean('ai_content') ?? false,
        paidPromotion: o.getBoolean('paid_promotion') ?? false, recordingDate: o.getString('recording_date'),
      });
    } catch (e) { return interaction.editReply({ embeds: [err(errText(T, e))] }); }

    // Miniature (pièce jointe Discord)
    let thumb = null;
    const att = o.getAttachment('thumbnail');
    if (att) {
      if (!['image/png', 'image/jpeg'].includes(att.contentType) || att.size > 2 * 1024 * 1024) return interaction.editReply({ embeds: [err(T('up_bad_thumb'))] });
      try { const r = await fetch(att.url, { signal: AbortSignal.timeout(30_000) }); thumb = { data: Buffer.from(await r.arrayBuffer()), mime: att.contentType }; }
      catch { return interaction.editReply({ embeds: [err(T('up_bad_thumb'))] }); }
    }
    const playlistId = o.getString('playlist');
    const playlistName = playlistId ? ((await listPlaylists().catch(() => [])).find(p => p.id === playlistId)?.title ?? playlistId) : null;

    // Vérifications avant de proposer la publication
    const duration = await probeDuration(real.real);
    if (duration && duration > MAX_DURATION_S) return interaction.editReply({ embeds: [err(T('up_too_long', { dur: fmtDur(duration) }))] });
    const warnings = [];
    if (duration && duration > 900) { const c = await channelInfo().catch(() => null); if (c?.longUploads && c.longUploads !== 'allowed') return interaction.editReply({ embeds: [err(T('up_long_blocked'))] }); }
    if (meta.forcedPrivate) warnings.push(T('up_w_forced_private'));
    if (o.getBoolean('paid_promotion')) warnings.push(T('up_w_paid'));

    const s = meta.body.status; const yes = (b) => (b ? T('up_yes') : T('up_no'));
    const visLabel = { private: T('up_vis_private'), unlisted: T('up_vis_unlisted'), public: T('up_vis_public') }[s.privacyStatus];
    const lines = [
      `**${T('up_l_file')}** \`${clip(entry.rel, 80)}\` — ${humanBytes(entry.size)}${duration ? ` · ${fmtDur(duration)}` : ''}`,
      `**${T('up_l_title')}** ${meta.body.snippet.title}`,
      `**${T('up_l_desc')}** ${meta.body.snippet.description ? clip(meta.body.snippet.description.replace(/\n+/g, ' ⏎ '), 200) : '—'}`,
      `**${T('up_l_vis')}** ${visLabel}${s.publishAt ? ` → ${T('up_l_sched', { when: `<t:${Math.floor(new Date(s.publishAt).getTime() / 1000)}:F>` })}` : ''}`,
      `**${T('up_l_cat')}** ${CATEGORIES.find(([v]) => v === meta.body.snippet.categoryId)?.[1] ?? meta.body.snippet.categoryId}`,
      `**${T('up_l_tags')}** ${meta.body.snippet.tags?.join(', ') || '—'}`,
      `**${T('up_l_playlist')}** ${playlistName ?? '—'}   **${T('up_l_thumb')}** ${thumb ? '✔' : '—'}`,
      `**${T('up_l_kids')}** ${yes(s.selfDeclaredMadeForKids)}   **${T('up_l_notify')}** ${yes(o.getBoolean('notify_subscribers') ?? true)}`,
      `**${T('up_l_lang')}** ${meta.body.snippet.defaultLanguage ?? '—'}   **${T('up_l_license')}** ${s.license === 'creativeCommon' ? 'Creative Commons' : 'YouTube'}`,
      `**${T('up_l_embed')}** ${yes(s.embeddable)}   **${T('up_l_stats')}** ${yes(s.publicStatsViewable)}`,
      `**${T('up_l_ai')}** ${yes(s.containsSyntheticMedia)}   **${T('up_l_paid')}** ${yes(!!meta.body.paidProductPlacementDetails)}`,
      ...(meta.body.recordingDetails ? [`**${T('up_l_recdate')}** ${o.getString('recording_date')}`] : []),
      ...(warnings.length ? ['', ...warnings.map(w => `⚠️ ${w}`)] : []),
    ];
    const id = interaction.id;
    const row = (disabled = false) => new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`ytup_go_${id}`).setLabel(T('up_btn_go')).setStyle(s.privacyStatus === 'public' ? ButtonStyle.Danger : ButtonStyle.Success).setDisabled(disabled),
      new ButtonBuilder().setCustomId(`ytup_no_${id}`).setLabel(T('up_btn_no')).setStyle(ButtonStyle.Secondary).setDisabled(disabled));
    const msg = await interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: T('up_confirm_title'), description: lines.join('\n'), footer: T('up_confirm_footer') })], components: [row()] });

    let click;
    try { click = await msg.awaitMessageComponent({ componentType: ComponentType.Button, time: 180_000, filter: i => i.user.id === interaction.user.id && i.customId.endsWith(String(id)) }); }
    catch { return interaction.editReply({ embeds: [err(T('up_timeout'))], components: [] }).catch(() => {}); }
    if (click.customId.startsWith('ytup_no_')) return click.update({ embeds: [ok(T('up_aborted'))], components: [] });
    if (current) return click.update({ embeds: [err(T('up_busy', { name: clip(current.name, 60) }))], components: [] });

    // ── Envoi ────────────────────────────────────────────────────────────────
    current = { userId: interaction.user.id, name: entry.name, sent: 0, total: entry.size, started: Date.now(), controller: new AbortController() };
    const st = current;
    await click.update({ embeds: [makeEmbed({ color: Colors.brand, description: T('up_progress', { name: clip(entry.name, 80), bar: bar(0), pct: 0, sent: '0 B', total: humanBytes(entry.size) }) })], components: [] });
    let lastEdit = 0;
    try {
      let video;
      try {
        video = await uploadVideo({ filePath: real.real, body: meta.body, parts: meta.parts, notifySubscribers: o.getBoolean('notify_subscribers') ?? true, signal: st.controller.signal,
          onProgress: ({ sent, total }) => {
            st.sent = sent; st.total = total;
            if (Date.now() - lastEdit > 12_000) { lastEdit = Date.now(); const p = sent / total;
              interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('up_progress', { name: clip(entry.name, 80), bar: bar(p), pct: Math.round(p * 100), sent: humanBytes(sent), total: humanBytes(total) }) })] }).catch(() => {}); }
          } });
      } catch (e) {
        // « paid promotion » pas accepté par l'API : on réessaie sans (à régler dans YouTube Studio)
        if (meta.body.paidProductPlacementDetails && e instanceof YtError && /paidProductPlacement|invalid/i.test(`${e.code} ${e.message}`)) {
          delete meta.body.paidProductPlacementDetails; meta.parts = meta.parts.replace(',paidProductPlacementDetails', ''); warnings.push(T('up_w_paid_failed'));
          video = await uploadVideo({ filePath: real.real, body: meta.body, parts: meta.parts, notifySubscribers: o.getBoolean('notify_subscribers') ?? true, signal: st.controller.signal });
        } else throw e;
      }
      const vid = video.id; const final = video.status?.privacyStatus ?? s.privacyStatus;
      const out = [T('up_done', { url: `https://youtu.be/${vid}` }), `${T('up_l_vis')} ${{ private: T('up_vis_private'), unlisted: T('up_vis_unlisted'), public: T('up_vis_public') }[final] ?? final}${s.publishAt ? ` → <t:${Math.floor(new Date(s.publishAt).getTime() / 1000)}:F>` : ''}`];
      if (!s.publishAt && final !== s.privacyStatus) out.push(`⚠️ ${T('up_w_locked', { asked: s.privacyStatus, got: final })}`);
      if (thumb) { try { await setThumbnail(vid, thumb.data, thumb.mime); out.push(T('up_thumb_ok')); } catch (e) { out.push(`⚠️ ${T('up_thumb_fail', { msg: errText(T, e) })}`); } }
      if (playlistId) { try { await addToPlaylist(vid, playlistId); out.push(T('up_playlist_ok', { name: playlistName })); } catch (e) { out.push(`⚠️ ${T('up_playlist_fail', { msg: errText(T, e) })}`); } }
      for (const w of warnings.filter(w => w === T('up_w_paid_failed'))) out.push(`⚠️ ${w}`);
      out.push(T('up_after', { studio: `https://studio.youtube.com/video/${vid}/edit` }));
      return await deliver(interaction, { embeds: [makeEmbed({ color: Colors.success, title: T('up_done_title'), description: out.join('\n') })], components: [] });
    } catch (e) {
      if (!(e instanceof YtError && e.code === 'cancelled')) console.error('[Upload]', e);
      return await deliver(interaction, { embeds: [err(errText(T, e))], components: [] });
    } finally { current = null; }
  },
};
