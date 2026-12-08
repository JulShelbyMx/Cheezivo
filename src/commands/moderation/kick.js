// src/commands/moderation/kick.js
import { logEventOn } from '../../utils/logEvents.js';
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('KickMembers')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Kick a member')
    .addUserOption(o => o.setName('user').setDescription('Member to kick').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const target = interaction.options.getUser('user');
    const reason = interaction.options.getString('reason') ?? 'No reason provided';
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) return interaction.editReply({ embeds: [err(tr('Member not found.'))] });
    if (!member.kickable) return interaction.editReply({ embeds: [err(tr('I can\'t kick this member.'))] });
    if (member.id === interaction.user.id) return interaction.editReply({ embeds: [err(tr('You can\'t kick yourself.'))] });
    await member.kick(`[${interaction.user.tag}] ${reason}`);

    const cfg = await getGuild(interaction.guild.id);
    if (logEventOn(cfg, 'memberKick')) {
      const ch = interaction.guild.channels.cache.get(cfg.logs.channelId);
      if (ch) await ch.send({ embeds: [makeEmbed({ color: Colors.warn, title: tr('👟 Member Kicked'), fields: [
        { name: tr('User'), value: `${target.tag}`, inline: true },
        { name: tr('Moderator'), value: interaction.user.tag, inline: true },
        { name: tr('Reason'), value: reason },
      ]})] }).catch(() => {});
    }

    return interaction.editReply({ embeds: [ok(tr('**{0}** has been kicked.\nReason: {1}', target.tag, reason))] });
  },
};
