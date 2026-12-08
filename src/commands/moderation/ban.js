// src/commands/moderation/ban.js
import { logEventOn } from '../../utils/logEvents.js';
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors, parseDuration, humanDuration } from '../../utils/index.js';
import { getGuild, TempAction } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('BanMembers')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a member')
    .addUserOption(o => o.setName('user').setDescription('Member to ban').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason'))
    .addStringOption(o => o.setName('duration').setDescription('Duration (e.g. 1d, 12h, 30m) — leave empty for permanent'))
    .addIntegerOption(o => o.setName('delete_days').setDescription('Days of messages to delete (0-7)').setMinValue(0).setMaxValue(7)),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });

    const target   = interaction.options.getUser('user');
    const reason   = interaction.options.getString('reason') ?? 'No reason provided';
    const durStr   = interaction.options.getString('duration');
    const delDays  = interaction.options.getInteger('delete_days') ?? 0;
    const duration = durStr ? parseDuration(durStr) : null;

    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (member) {
      if (!member.bannable) return interaction.editReply({ embeds: [err(tr('I can\'t ban this member (higher role or same rank).'))] });
      if (member.id === interaction.user.id) return interaction.editReply({ embeds: [err(tr('You can\'t ban yourself.'))] });
    }

    try {
      await interaction.guild.bans.create(target.id, { reason: `[${interaction.user.tag}] ${reason}`, deleteMessageDays: delDays });
    } catch {
      return interaction.editReply({ embeds: [err(tr('Failed to ban this user.'))] });
    }

    if (duration) {
      const expiresAt = new Date(Date.now() + duration);
      await TempAction.create({ guildId: interaction.guild.id, userId: target.id, type: 'ban', expiresAt, reason, moderatorId: interaction.user.id });
    }

    const cfg = await getGuild(interaction.guild.id);
    if (logEventOn(cfg, 'memberBan')) {
      const ch = interaction.guild.channels.cache.get(cfg.logs.channelId);
      if (ch) await ch.send({ embeds: [makeEmbed({ color: Colors.error, title: tr('🔨 Member Banned'), fields: [
        { name: tr('User'),       value: `${target.tag} (${target.id})`, inline: true },
        { name: tr('Moderator'),  value: interaction.user.tag, inline: true },
        { name: tr('Duration'),   value: duration ? humanDuration(duration) : tr('Permanent'), inline: true },
        { name: tr('Reason'),     value: reason },
      ]})] }).catch(() => {});
    }

    return interaction.editReply({ embeds: [ok(tr('**{0}** has been banned.\nReason: {1}\nDuration: {2}', target.tag, reason, duration ? humanDuration(duration) : tr('Permanent')))] });
  },
};
