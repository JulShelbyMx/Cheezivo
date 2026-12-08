// src/commands/utilities/alertes.js — /alertes : alertes Twitch, YouTube, Kick et TikTok (remplace /twitch).
// Pour les administrateurs du serveur. Réservé au propriétaire du bot : enregistrement des lives (record, skip-record), download, storage.
import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { TwitchAlert, Alert, getGuild } from '../../models/index.js';
import { LOCAL_ENABLED, B2_ENABLED, STORAGE_MODE } from '../../handlers/storage.js';
import { PlatformError, resolveYoutube, fetchKick, fetchTiktok, cleanHandle } from '../../handlers/platforms.js';
import { mentionOf, COLORS, PLATFORM_LABEL, PLATFORM_EMOJI } from '../../handlers/alerts.js';
import { runOwnerSub } from '../../handlers/alertsOwner.js';
import { isOwner } from '../../utils/permissions.js';
import { tFor } from '../../utils/lang.js';

const storageLabel = (T) => T(STORAGE_MODE === 'both' ? 'tw_store_both' : STORAGE_MODE === 'b2' ? 'tw_store_b2' : 'tw_store_local');

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageGuild')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

async function fetchStreamer(login) {
  if (!process.env.TWITCH_CLIENT_ID || !process.env.TWITCH_CLIENT_SECRET) return null;
  const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     process.env.TWITCH_CLIENT_ID,
      client_secret: process.env.TWITCH_CLIENT_SECRET,
      grant_type:    'client_credentials',
    }),
  });
  if (!tokenRes.ok) return null;
  const { access_token } = await tokenRes.json();
  const res = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, {
    headers: {
      'Authorization': `Bearer ${access_token}`,
      'Client-Id':     process.env.TWITCH_CLIENT_ID,
    },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.data?.[0] ?? null;
}

/**
 * Fetches a streamer's current title/game (even when offline) to initialise
 * lastTitle/lastGameName when the alert is created. Without it those fields stay
 * empty until the first live/offline cycle and the very first real title change
 * goes unnoticed (silently ignored by the change detection in handlers/twitch.js).
 */
async function fetchChannelInfo(broadcasterId) {
  if (!process.env.TWITCH_CLIENT_ID || !process.env.TWITCH_CLIENT_SECRET) return null;
  const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     process.env.TWITCH_CLIENT_ID,
      client_secret: process.env.TWITCH_CLIENT_SECRET,
      grant_type:    'client_credentials',
    }),
  });
  if (!tokenRes.ok) return null;
  const { access_token } = await tokenRes.json();
  const res = await fetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${broadcasterId}`, {
    headers: {
      'Authorization': `Bearer ${access_token}`,
      'Client-Id':     process.env.TWITCH_CLIENT_ID,
    },
  });
  if (!res.ok) return null;
  const data = await res.json();
  return data.data?.[0] ?? null;
}

const PLATFORMS = ['twitch', 'youtube', 'kick', 'tiktok'];
export const MAX_ALERTS_PER_GUILD = 25;
export const MAX_TIKTOK_PER_GUILD = 5;
// Options qui n'existent que sur certaines plateformes (les autres sont ignorées avec un avertissement)
export const APPLIES = { twitch: ['offline', 'changes', 'vod', 'record'], kick: ['offline', 'changes'], youtube: ['videos', 'shorts', 'live'], tiktok: ['offline', 'live'] };
const TOGGLES = ['offline', 'changes', 'vod', 'videos', 'shorts', 'live'];

const isUserLike = (m) => !!(m && (m.username || m.user));
const pingFields = (m, guildId) => (!m ? {} : isUserLike(m) ? { pingUserId: (m.user ?? m).id, pingRoleId: null } : { pingRoleId: m.id, pingUserId: null });

/** Valide le compte auprès de la plateforme ; retourne { account, name, url, avatar, baseline } ou lève PlatformError. */
async function verify(platform, input) {
  if (platform === 'twitch') {
    const login = cleanHandle(input, 'twitch.tv');
    if (!/^[a-z0-9_]{2,25}$/.test(login)) throw new PlatformError('bad_input', 'Invalid Twitch username');
    const u = await fetchStreamer(login);
    if (!u) throw new PlatformError('not_found', 'Twitch streamer not found');
    const info = await fetchChannelInfo(u.id).catch(() => null);
    return { account: login, name: u.display_name, url: `https://twitch.tv/${login}`, avatar: u.profile_image_url, info };
  }
  if (platform === 'youtube') { const r = await resolveYoutube(input); return { account: r.account, name: r.name, url: r.url, snapshot: r.snapshot }; }
  if (platform === 'kick') { const slug = cleanHandle(input, 'kick.com'); const s = await fetchKick(slug); return { account: slug, name: s.name, url: s.url, avatar: s.avatar, snapshot: s }; }
  const user = cleanHandle(input, 'tiktok.com'); const s = await fetchTiktok(user); return { account: user, name: s.name || user, url: s.url, snapshot: s };
}

const errKey = (e) => ({ not_found: 'al_e_not_found', private: 'al_e_private', blocked: 'al_e_blocked', unreachable: 'al_e_unreachable', bad_input: 'al_e_bad_input', parse: 'al_e_parse', tools: 'al_e_tools' }[e.code] ?? 'al_e_unreachable');

function summaryLines(T, platform, o) {
  const on = (b) => (b ? '✅' : '❌');
  if (platform === 'twitch') return [`🔴 ${T('al_s_live')}`, `${on(o.offline)} ${T('al_s_offline')}`, `${on(o.changes)} ${T('al_s_changes')}`, `${on(o.vod)} ${T('al_s_vod')}`];
  if (platform === 'kick') return [`🔴 ${T('al_s_live')}`, `${on(o.offline)} ${T('al_s_offline')}`, `${on(o.changes)} ${T('al_s_changes')}`];
  if (platform === 'youtube') return [`${on(o.videos)} ${T('al_s_videos')}`, `${on(o.shorts)} ${T('al_s_shorts')}`, `${on(o.live)} ${T('al_s_yt_live')}`];
  return [`✅ ${T('al_s_posts')}`, `${on(o.live)} ${T('al_s_live')}`, `${on(o.offline)} ${T('al_s_offline')}`];
}
const toggleState = (platform, a) => (platform === 'twitch'
  ? { offline: a.notifyOffline !== false, changes: a.notifyChanges !== false, vod: !!a.vodAlerts }
  : { offline: !!a.notify?.offline, changes: !!a.notify?.changes, videos: a.notify?.videos !== false, shorts: a.notify?.shorts !== false, live: a.notify?.live !== false });

async function findAlert(guildId, value) {
  const [platform, ...rest] = String(value ?? '').split(':'); const account = rest.join(':');
  if (!PLATFORMS.includes(platform) || !account) return null;
  if (platform === 'twitch') { const doc = await TwitchAlert.findOne({ guildId, twitchLogin: account }); return doc && { platform, doc, account, name: doc.twitchLogin }; }
  const doc = await Alert.findOne({ guildId, platform, account }); return doc && { platform, doc, account, name: doc.name || doc.account };
}

export default {
  data: new SlashCommandBuilder()
    .setName('alertes')
    .setDescription('Alerts for Twitch, YouTube, Kick and TikTok (live, videos, shorts, posts…)')
    .setDMPermission(false)

    .addSubcommand(s => s.setName('add').setDescription('Add an alert for an account')
      .addStringOption(o => o.setName('platform').setDescription('Platform').setRequired(true).addChoices(
        { name: 'Twitch', value: 'twitch' }, { name: 'YouTube', value: 'youtube' }, { name: 'Kick', value: 'kick' }, { name: 'TikTok', value: 'tiktok' }))
      .addStringOption(o => o.setName('account').setDescription('Name or link: streamer, YouTube channel (@name or link), Kick, TikTok').setRequired(true).setMaxLength(200))
      .addChannelOption(o => o.setName('channel').setDescription('Channel for the alerts').setRequired(true).addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addMentionableOption(o => o.setName('ping').setDescription('Role or member to mention'))
      .addBooleanOption(o => o.setName('offline').setDescription('Twitch/Kick/TikTok: also say when the live is over (default: no)'))
      .addBooleanOption(o => o.setName('changes').setDescription('Twitch/Kick: also announce title / category changes (default: no)'))
      .addBooleanOption(o => o.setName('vod').setDescription('Twitch: announce new VODs (default: no)'))
      .addBooleanOption(o => o.setName('videos').setDescription('YouTube: announce new videos (default: yes)'))
      .addBooleanOption(o => o.setName('shorts').setDescription('YouTube: announce new Shorts (default: yes)'))
      .addBooleanOption(o => o.setName('live').setDescription('YouTube/TikTok: announce live streams (default: yes)'))
      .addBooleanOption(o => o.setName('record').setDescription('Twitch, bot owner only: record the live')))

    .addSubcommand(s => s.setName('edit').setDescription('Change an alert')
      .addStringOption(o => o.setName('alert').setDescription('Alert to change').setRequired(true).setAutocomplete(true))
      .addChannelOption(o => o.setName('channel').setDescription('New channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
      .addMentionableOption(o => o.setName('ping').setDescription('New role or member to mention'))
      .addBooleanOption(o => o.setName('no_ping').setDescription('Stop mentioning anyone'))
      .addBooleanOption(o => o.setName('offline').setDescription('Twitch/Kick/TikTok: live over message'))
      .addBooleanOption(o => o.setName('changes').setDescription('Twitch/Kick: title / category changes'))
      .addBooleanOption(o => o.setName('vod').setDescription('Twitch: new VODs'))
      .addBooleanOption(o => o.setName('videos').setDescription('YouTube: new videos'))
      .addBooleanOption(o => o.setName('shorts').setDescription('YouTube: new Shorts'))
      .addBooleanOption(o => o.setName('live').setDescription('YouTube/TikTok: live streams'))
      .addBooleanOption(o => o.setName('record').setDescription('Twitch, bot owner only: record the live')))

    .addSubcommand(s => s.setName('remove').setDescription('Remove an alert')
      .addStringOption(o => o.setName('alert').setDescription('Alert to remove').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('list').setDescription('Show all the alerts of this server'))
    .addSubcommand(s => s.setName('test').setDescription('Send a test message to check the bot can post in the alert channel')
      .addStringOption(o => o.setName('alert').setDescription('Alert to test').setRequired(true).setAutocomplete(true)))

    .addSubcommand(s => s.setName('storage').setDescription('Bot owner: storage used by recordings and downloads'))
    .addSubcommand(s => s.setName('skip-record').setDescription('Bot owner: do NOT record the current Twitch live (deletes it). The next live is recorded as usual')
      .addStringOption(o => o.setName('streamer').setDescription('Twitch streamer name').setRequired(true)))
    .addSubcommand(s => s.setName('download').setDescription('Bot owner: download an already-published Twitch VOD')
      .addStringOption(o => o.setName('url').setDescription('VOD link, e.g. https://www.twitch.tv/videos/123456789').setRequired(true))),

  async autocomplete(interaction) {
    const q = interaction.options.getFocused().toLowerCase(), gid = interaction.guildId;
    const [tw, ot] = await Promise.all([TwitchAlert.find({ guildId: gid }).lean(), Alert.find({ guildId: gid }).lean()]);
    const rows = [...tw.map(a => ({ platform: 'twitch', account: a.twitchLogin, name: a.twitchLogin })), ...ot.map(a => ({ platform: a.platform, account: a.account, name: a.name || a.account }))];
    return interaction.respond(rows.filter(r => `${r.platform} ${r.name}`.toLowerCase().includes(q)).slice(0, 25)
      .map(r => ({ name: `${PLATFORM_EMOJI[r.platform]} ${PLATFORM_LABEL[r.platform]} · ${r.name}`.slice(0, 100), value: `${r.platform}:${r.account}`.slice(0, 100) })));
  },

  async execute(interaction) {
    const T = await tFor(interaction);
    const owner = isOwner(interaction.user.id);
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(T('perm_staff_only'))], ephemeral: true });
    const sub = interaction.options.getSubcommand(), gid = interaction.guild.id;

    // Réservé au propriétaire du bot : enregistrement, VOD, stockage (ils utilisent le disque et la bande passante de la VM)
    if (['storage', 'skip-record', 'download'].includes(sub) || interaction.options.getBoolean('record') !== null && !owner) {
      if (!owner) return interaction.reply({ embeds: [err(T('al_owner_only'))], ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    if (['storage', 'skip-record', 'download'].includes(sub)) {
      if (!process.env.TWITCH_CLIENT_ID || !process.env.TWITCH_CLIENT_SECRET) return interaction.editReply({ embeds: [err(T('tw_keys_missing'))] });
      return runOwnerSub(sub, interaction, T);
    }

    // ── ADD ───────────────────────────────────────────────────────────────────
    if (sub === 'add') {
      const platform = interaction.options.getString('platform'), channel = interaction.options.getChannel('channel');
      const input = interaction.options.getString('account');
      const wantRecord = interaction.options.getBoolean('record') ?? false;
      if (platform === 'twitch' && (!process.env.TWITCH_CLIENT_ID || !process.env.TWITCH_CLIENT_SECRET)) return interaction.editReply({ embeds: [err(T('tw_keys_missing'))] });
      if (wantRecord && platform !== 'twitch') return interaction.editReply({ embeds: [err(T('al_record_twitch_only'))] });
      if (wantRecord && !LOCAL_ENABLED && !B2_ENABLED) return interaction.editReply({ embeds: [err(T('tw_storage_error'))] });

      const me = interaction.guild.members.me ?? await interaction.guild.members.fetchMe().catch(() => null);
      const perms = me && channel.permissionsFor(me);
      if (perms && !(perms.has('ViewChannel') && perms.has('SendMessages') && perms.has('EmbedLinks'))) return interaction.editReply({ embeds: [err(T('al_e_channel_perms', { channel: channel.id }))] });

      if (!owner) {
        const [a, b, tt] = await Promise.all([TwitchAlert.countDocuments({ guildId: gid }), Alert.countDocuments({ guildId: gid }), Alert.countDocuments({ guildId: gid, platform: 'tiktok' })]);
        if (a + b >= MAX_ALERTS_PER_GUILD) return interaction.editReply({ embeds: [err(T('al_e_limit', { n: MAX_ALERTS_PER_GUILD }))] });
        if (platform === 'tiktok' && tt >= MAX_TIKTOK_PER_GUILD) return interaction.editReply({ embeds: [err(T('al_e_limit_tiktok', { n: MAX_TIKTOK_PER_GUILD }))] });
      }

      await interaction.editReply({ embeds: [makeEmbed({ color: Colors.warn, description: T('al_checking', { platform: PLATFORM_LABEL[platform] }) })] });
      let v;
      try { v = await verify(platform, input); }
      catch (e) { if (!(e instanceof PlatformError)) console.error('[Alertes] add:', e); return interaction.editReply({ embeds: [err(T(errKey(e), { platform: PLATFORM_LABEL[platform], detail: String(e.message).slice(0, 180) }))] }); }

      const dup = platform === 'twitch' ? await TwitchAlert.findOne({ guildId: gid, twitchLogin: v.account }) : await Alert.findOne({ guildId: gid, platform, account: v.account });
      if (dup) return interaction.editReply({ embeds: [err(T('tw_exists', { login: v.name }))] });

      const ping = pingFields(interaction.options.getMentionable('ping'), gid);
      const o = { offline: interaction.options.getBoolean('offline') ?? false, changes: interaction.options.getBoolean('changes') ?? false, vod: interaction.options.getBoolean('vod') ?? false,
        videos: interaction.options.getBoolean('videos') ?? true, shorts: interaction.options.getBoolean('shorts') ?? true, live: interaction.options.getBoolean('live') ?? true };
      const ignored = TOGGLES.filter(k => interaction.options.getBoolean(k) !== null && !APPLIES[platform].includes(k));

      if (platform === 'twitch') {
        await TwitchAlert.create({ guildId: gid, channelId: channel.id, twitchLogin: v.account, pingUserId: ping.pingUserId ?? null, pingRoleId: ping.pingRoleId ?? null,
          vodAlerts: o.vod, recordEnabled: wantRecord, notifyOffline: o.offline, notifyChanges: o.changes, lastOnline: false,
          lastTitle: v.info?.title ?? '', lastGameName: v.info?.game_name ?? '', lastVodId: null });
      } else {
        const snap = v.snapshot ?? {};
        await Alert.create({ guildId: gid, platform, account: v.account, name: v.name, url: v.url, channelId: channel.id, ...ping,
          notify: { live: o.live, offline: o.offline, changes: o.changes, videos: o.videos, shorts: o.shorts },
          // état de départ : le contenu déjà publié n'est PAS annoncé (seulement ce qui paraît après)
          state: { live: false, title: snap.title ?? '', category: snap.category ?? '', streamId: '', seen: (snap.items ?? []).map(i => i.id) } });
      }

      const shown = platform === 'twitch' ? { offline: o.offline, changes: o.changes, vod: o.vod } : o;
      const lines = summaryLines(T, platform, shown);
      const fields = [
        { name: T('al_f_account'), value: `[${v.name}](${v.url})`, inline: true }, { name: T('tw_f_channel'), value: `<#${channel.id}>`, inline: true },
        { name: T('tw_f_ping'), value: ping.pingRoleId ? (ping.pingRoleId === gid ? '@everyone' : `<@&${ping.pingRoleId}>`) : ping.pingUserId ? `<@${ping.pingUserId}>` : T('tw_nobody'), inline: true },
        { name: T('tw_f_alerts'), value: lines.join('\n') }];
      if (platform === 'twitch') fields.splice(3, 0, { name: T('tw_f_record'), value: wantRecord ? T('tw_enabled_in', { store: storageLabel(T) }) : T('tw_disabled'), inline: true });
      if (ignored.length) fields.push({ name: '⚠️', value: T('al_ignored', { opts: ignored.join(', '), platform: PLATFORM_LABEL[platform] }) });
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.success, title: T('al_added_title', { platform: PLATFORM_LABEL[platform] }), thumbnail: v.avatar || undefined, fields,
        footer: T('al_added_footer') })] });
    }

    // ── EDIT / REMOVE / TEST : on retrouve l'alerte choisie ──────────────────
    if (['edit', 'remove', 'test'].includes(sub)) {
      const found = await findAlert(gid, interaction.options.getString('alert'));
      if (!found) return interaction.editReply({ embeds: [err(T('al_e_no_alert'))] });
      const { platform, doc, name } = found;

      if (sub === 'remove') {
        await doc.deleteOne();
        if (platform === 'twitch') { try { (await import('../../handlers/recorder.js')).stopRecording(doc.twitchLogin); } catch {} }
        return interaction.editReply({ embeds: [ok(T('tw_removed', { login: name }))] });
      }

      if (sub === 'test') {
        const ch = interaction.guild.channels.cache.get(doc.channelId);
        if (!ch) return interaction.editReply({ embeds: [err(T('al_e_channel_gone'))] });
        try {
          await ch.send({ content: `${mentionOf(doc)}${T('al_test_msg', { name, platform: PLATFORM_LABEL[platform] })}`, embeds: [makeEmbed({ color: COLORS[platform], description: T('al_test_desc') })] });
          return interaction.editReply({ embeds: [ok(T('al_test_ok', { channel: doc.channelId }))] });
        } catch (e) { return interaction.editReply({ embeds: [err(T('al_e_channel_perms', { channel: doc.channelId }))] }); }
      }

      // edit
      const channel = interaction.options.getChannel('channel'), pingOpt = interaction.options.getMentionable('ping'), noPing = interaction.options.getBoolean('no_ping');
      const set = {}, ignored = [];
      const rec = interaction.options.getBoolean('record');
      if (rec !== null) {
        if (platform !== 'twitch') ignored.push('record');
        else {
          if (rec && !LOCAL_ENABLED && !B2_ENABLED) return interaction.editReply({ embeds: [err(T('tw_storage_error'))] });
          set.recordEnabled = rec;
        }
      }
      for (const k of TOGGLES) {
        const v = interaction.options.getBoolean(k); if (v === null) continue;
        if (!APPLIES[platform].includes(k)) { ignored.push(k); continue; }
        if (platform === 'twitch') set[k === 'offline' ? 'notifyOffline' : k === 'changes' ? 'notifyChanges' : 'vodAlerts'] = v;
        else set[`notify.${k}`] = v;
      }
      if (channel) set.channelId = channel.id;
      if (noPing) { set.pingUserId = null; set.pingRoleId = null; }
      else if (pingOpt) Object.assign(set, pingFields(pingOpt, gid));
      if (!Object.keys(set).length && !ignored.length) return interaction.editReply({ embeds: [err(T('al_e_nothing'))] });
      if (Object.keys(set).length) await (platform === 'twitch' ? TwitchAlert : Alert).updateOne({ _id: doc._id }, { $set: set });
      if (set.recordEnabled === false) { try { (await import('../../handlers/recorder.js')).stopRecording(doc.twitchLogin); } catch {} }
      const fresh = platform === 'twitch' ? await TwitchAlert.findById(doc._id) : await Alert.findById(doc._id);
      const t = toggleState(platform, fresh);
      const lines = [T('al_updated', { name }), ...summaryLines(T, platform, t)];
      if (platform === 'twitch') lines.push(`${fresh.recordEnabled ? '✅' : '❌'} ${T('tw_f_record')}`);
      if (ignored.length) lines.push('', `⚠️ ${T('al_ignored', { opts: [...new Set(ignored)].join(', '), platform: PLATFORM_LABEL[platform] })}`);
      return interaction.editReply({ embeds: [ok(lines.join('\n'))] });
    }

    // ── LIST ──────────────────────────────────────────────────────────────────
    if (sub === 'list') {
      const [tw, ot] = await Promise.all([TwitchAlert.find({ guildId: gid }), Alert.find({ guildId: gid })]);
      if (!tw.length && !ot.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('al_list_empty') })] });
      const rows = [...tw.map(a => ({ platform: 'twitch', name: a.twitchLogin, a })), ...ot.map(a => ({ platform: a.platform, name: a.name || a.account, a }))];
      const fields = rows.slice(0, 25).map(({ platform, name, a }) => {
        const lines = [`${T('tw_l_channel')}: <#${a.channelId}>`, `${T('tw_l_ping')}: ${a.pingRoleId ? (a.pingRoleId === gid ? '@everyone' : `<@&${a.pingRoleId}>`) : a.pingUserId ? `<@${a.pingUserId}>` : T('tw_none')}`];
        const t = toggleState(platform, a);
        lines.push(summaryLines(T, platform, t).join(' · '));
        if (platform === 'twitch') lines.push(`${a.recordEnabled ? '✅' : '❌'} ${T('tw_l_record')}`);
        return { name: `${PLATFORM_EMOJI[platform]} ${PLATFORM_LABEL[platform]} · ${name}`.slice(0, 256), value: lines.join('\n').slice(0, 1024), inline: true };
      });
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: T('al_list_title', { count: rows.length }), fields })] });
    }
  },
};
