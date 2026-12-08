// /backup create | load | list | info | delete | status | cancel
import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType } from 'discord.js';
import { makeEmbed, Colors, ok, err, warn, progressBar } from '../../utils/index.js';
import { Backup } from '../../models/index.js';
import { tr, runInGuildLang } from '../../utils/lang.js';
import { snapshot, restore, counts, jobs, MAX_BACKUPS_PER_GUILD } from '../../handlers/backup.js';
import { randomBytes } from 'node:crypto';

const newId = () => randomBytes(4).toString('hex'); // 8 chars
const stamp = (d) => `<t:${Math.floor(new Date(d).getTime() / 1000)}:f>`;
const kb = (n) => `${Math.max(1, Math.round((n ?? 0) / 1024))} KB`;

export default {
  data: new SlashCommandBuilder()
    .setName('backup')
    .setDescription('Save and restore your server\'s roles & channels')
    .setDMPermission(false)
    .addSubcommand(s => s.setName('create').setDescription('Save the roles and channels of this server')
      .addStringOption(o => o.setName('name').setDescription('A name for this backup').setMaxLength(60)))
    .addSubcommand(s => s.setName('load').setDescription('Restore a backup on this server')
      .addStringOption(o => o.setName('backup').setDescription('Backup to restore').setRequired(true).setAutocomplete(true))
      .addBooleanOption(o => o.setName('roles').setDescription('Restore roles (default: yes)'))
      .addBooleanOption(o => o.setName('channels').setDescription('Restore channels & categories (default: yes)'))
      .addBooleanOption(o => o.setName('clean').setDescription('DANGER: delete existing channels/roles first (default: no)')))
    .addSubcommand(s => s.setName('list').setDescription('List this server\'s backups')
      .addBooleanOption(o => o.setName('all').setDescription('Also show the backups YOU made on other servers (to copy a server here)')))
    .addSubcommand(s => s.setName('info').setDescription('Show what a backup contains')
      .addStringOption(o => o.setName('backup').setDescription('Backup').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('delete').setDescription('Delete a backup')
      .addStringOption(o => o.setName('backup').setDescription('Backup').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('status').setDescription('Show the progress of a running backup/restore'))
    .addSubcommand(s => s.setName('cancel').setDescription('Stop a running restore')),

  async autocomplete(interaction) {
    const q = interaction.options.getFocused().toLowerCase();
    // Ses sauvegardes : celles de ce serveur + celles qu'il a créées lui-même sur d'autres serveurs (pour copier un serveur).
    const list = await Backup.find({ $or: [{ guildId: interaction.guildId }, { createdBy: interaction.user.id }] }).sort({ createdAt: -1 }).limit(50).lean();
    return interaction.respond(list.filter(b => `${b.name} ${b.backupId}`.toLowerCase().includes(q)).slice(0, 25)
      .map(b => ({ name: `${b.name} · ${b.backupId}${b.guildId === interaction.guildId ? '' : ' · ↗ ' + (b.data?.guild?.name ?? 'autre serveur')}`.slice(0, 100), value: b.backupId })));
  },

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const gid = interaction.guildId;
    // interaction.guild peut être null si le serveur n'est pas (encore) en cache : on le récupère explicitement.
    let fetchErr = ''; const guild = interaction.guild ?? await interaction.client.guilds.fetch(gid).catch((e) => { fetchErr = `${e.code ?? ''} ${e.message}`.trim(); console.error('[backup] guild fetch failed:', gid, fetchErr); return null; });
    if (!guild && ['create', 'load'].includes(sub)) return interaction.reply({ embeds: [err(tr('Cannot access this server right now. Try again in a moment.') + (fetchErr ? `\n\`${fetchErr}\`` : ''))], ephemeral: true });
    // Une sauvegarde est accessible si elle vient de CE serveur, ou si c'est TOI qui l'as créée (même sur un autre serveur) → copie d'un serveur vers un autre.
    const find = () => Backup.findOne({ backupId: interaction.options.getString('backup'), $or: [{ guildId: gid }, { createdBy: interaction.user.id }] });
    const findHere = () => Backup.findOne({ guildId: gid, backupId: interaction.options.getString('backup') });

    if (sub === 'create') {
      await interaction.deferReply({ ephemeral: true });
      if (jobs.has(gid)) return interaction.editReply({ embeds: [err(tr('A backup operation is already running on this server. See `/backup status`.'))] });
      if (await Backup.countDocuments({ guildId: gid }) >= MAX_BACKUPS_PER_GUILD) return interaction.editReply({ embeds: [err(tr('Limit reached ({0} backups). Delete one with `/backup delete`.', MAX_BACKUPS_PER_GUILD))] });
      jobs.set(gid, { kind: 'create', total: 1, done: 0, step: '', startedAt: Date.now() });
      try {
        const data = await snapshot(guild);
        const b = await Backup.create({ guildId: gid, backupId: newId(), name: interaction.options.getString('name') ?? guild.name,
          createdBy: interaction.user.id, data, sizeBytes: Buffer.byteLength(JSON.stringify(data)) });
        const c = counts(data);
        return interaction.editReply({ embeds: [ok(tr('Backup **{0}** created (ID `{1}`): {2} roles, {3} categories, {4} channels.', b.name, b.backupId, c.roles, c.categories, c.channels))] });
      } catch (e) {
        return interaction.editReply({ embeds: [err(tr('Discord refused: {0}', e.message))] });
      } finally { jobs.delete(gid); }
    }

    if (sub === 'list') {
      const all = interaction.options.getBoolean('all') ?? false;
      const list = await Backup.find(all ? { $or: [{ guildId: gid }, { createdBy: interaction.user.id }] } : { guildId: gid }).sort({ createdAt: -1 }).lean();
      if (!list.length) return interaction.reply({ embeds: [makeEmbed({ description: tr('No backup yet. Create one with `/backup create`.') })], ephemeral: true });
      return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: tr('💾 Backups ({0}/{1})', list.length, MAX_BACKUPS_PER_GUILD),
        description: list.map(b => { const c = counts(b.data); return tr('`{0}` **{1}** — {2} · {3} roles, {4} channels', b.backupId, b.name, stamp(b.createdAt), c.roles, c.channels + c.categories) + (b.guildId === gid ? '' : ' · ↗ ' + (b.data?.guild?.name ?? '?')); }).join('\n') })] });
    }

    if (sub === 'info') {
      const b = await find();
      if (!b) return interaction.reply({ embeds: [err(tr('Backup not found.'))], ephemeral: true });
      const c = counts(b.data);
      return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: `💾 ${b.name}`, fields: [
        { name: tr('🆔 ID'), value: `\`${b.backupId}\``, inline: true },
        { name: tr('🏠 Source server'), value: b.guildId === gid ? tr('This server') : (b.data?.guild?.name ?? '?'), inline: true },
        { name: tr('📅 Created'), value: stamp(b.createdAt), inline: true },
        { name: tr('👤 Created by'), value: b.createdBy ? `<@${b.createdBy}>` : '—', inline: true },
        { name: tr('🎭 Roles'), value: String(c.roles), inline: true },
        { name: tr('📁 Categories'), value: String(c.categories), inline: true },
        { name: tr('💬 Channels'), value: String(c.channels), inline: true },
        { name: tr('💽 Size'), value: kb(b.sizeBytes), inline: true },
        { name: tr('📋 Roles'), value: b.data.roles.filter(r => !r.everyone).map(r => r.name).slice(0, 25).join(', ') || '—' },
      ], footer: tr('Messages, members, bans and emojis are not part of a backup.') })] });
    }

    if (sub === 'delete') {
      const b = await findHere();
      if (!b) return interaction.reply({ embeds: [err(tr('Backup not found.'))], ephemeral: true });
      await b.deleteOne();
      return interaction.reply({ embeds: [ok(tr('Backup **{0}** deleted.', b.name))], ephemeral: true });
    }

    if (sub === 'status') {
      const j = jobs.get(gid);
      if (!j) return interaction.reply({ embeds: [makeEmbed({ description: tr('Nothing is running right now.') })], ephemeral: true });
      return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: j.kind === 'load' ? tr('♻️ Restore in progress') : tr('💾 Backup in progress'),
        description: `${progressBar(j.done, Math.max(j.total, 1))} **${Math.min(100, Math.round(j.done / Math.max(j.total, 1) * 100))}%**\n${j.step ? `\`${j.step}\`` : ''}`,
        footer: tr('Started {0}s ago', Math.round((Date.now() - j.startedAt) / 1000)) })] });
    }

    if (sub === 'cancel') {
      const j = jobs.get(gid);
      if (!j || j.kind !== 'load') return interaction.reply({ embeds: [err(tr('No restore is running.'))], ephemeral: true });
      j.cancelled = true;
      return interaction.reply({ embeds: [ok(tr('Cancelling… the restore will stop after the current step. Items already created are kept.'))], ephemeral: true });
    }

    // ── load ──
    const b = await find();
    if (!b) return interaction.reply({ embeds: [err(tr('Backup not found.'))], ephemeral: true });
    if (jobs.has(gid)) return interaction.reply({ embeds: [err(tr('A backup operation is already running on this server. See `/backup status`.'))], ephemeral: true });
    const opts = { roles: interaction.options.getBoolean('roles') ?? true, channels: interaction.options.getBoolean('channels') ?? true,
      clean: interaction.options.getBoolean('clean') ?? false, keepChannelId: interaction.channelId };
    if (!opts.roles && !opts.channels) return interaction.reply({ embeds: [err(tr('Nothing to restore: enable roles and/or channels.'))], ephemeral: true });
    const c = counts(b.data);
    const msg = await interaction.reply({ ephemeral: true, fetchReply: true,
      embeds: [(opts.clean ? err : warn)(tr('Restore **{0}** ({1} roles, {2} channels)?{3}\n\nThis cannot be undone.', b.name + (b.guildId === gid ? '' : ` (↗ ${b.data?.guild?.name ?? '?'})`), c.roles, c.channels + c.categories,
        opts.clean ? tr('\n\n🚨 **CLEAN MODE: existing channels and roles will be DELETED first.**') : tr('\n\nExisting items with the same name are kept; only missing ones are created.')))],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('bk:yes').setLabel(tr('Yes, restore')).setStyle(opts.clean ? ButtonStyle.Danger : ButtonStyle.Success),
        new ButtonBuilder().setCustomId('bk:no').setLabel(tr('Cancel')).setStyle(ButtonStyle.Secondary))] });
    let pressed;
    try { pressed = await msg.awaitMessageComponent({ filter: i => i.user.id === interaction.user.id, time: 60_000 }); }
    catch { return interaction.editReply({ embeds: [warn(tr('Timed out: nothing was restored.'))], components: [] }).catch(() => {}); }
    if (pressed.customId === 'bk:no') return pressed.update({ embeds: [warn(tr('Cancelled: nothing was restored.'))], components: [] });

    await pressed.update({ embeds: [makeEmbed({ title: tr('♻️ Restore in progress'), description: tr('Starting…') })], components: [] });
    const job = { kind: 'load', backupId: b.backupId, total: 1, done: 0, step: '', cancelled: false, startedAt: Date.now() };
    jobs.set(gid, job);
    let last = 0;
    const onProgress = async () => {
      if (Date.now() - last < 4000) return; last = Date.now();
      await interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('♻️ Restore in progress'),
        description: `${progressBar(job.done, Math.max(job.total, 1))} **${Math.min(100, Math.round(job.done / Math.max(job.total, 1) * 100))}%**\n\`${job.step}\`` })] }).catch(() => {});
    };
    runInGuildLang(gid, async () => {
      try {
        const log = await restore(guild, b.data, { ...opts, onProgress }, job);
        await interaction.editReply({ embeds: [(log.cancelled ? warn : ok)(tr('{0}Restore finished: {1} roles and {2} channels created, {3} already existed, {4} failed.',
          log.cancelled ? tr('⛔ Cancelled. ') : '', log.createdRoles, log.createdChannels, log.skipped, log.failed))] }).catch(() => {});
      } catch (e) {
        await interaction.editReply({ embeds: [err(tr('Restore failed: {0}', e.message))] }).catch(() => {});
      } finally { jobs.delete(gid); }
    });
  },
};
