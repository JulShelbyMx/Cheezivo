// src/commands/moderation/unmute.js
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ModerateMembers')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('unmute')
    .setDescription('Remove a timeout from a member')
    .addUserOption(o => o.setName('user').setDescription('Member to unmute').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const target = interaction.options.getUser('user');
    const reason = interaction.options.getString('reason') ?? 'No reason provided';
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) return interaction.editReply({ embeds: [err(tr('Member not found.'))] });
    if (!member.isCommunicationDisabled()) return interaction.editReply({ embeds: [err(tr('This member is not muted.'))] });
    await member.timeout(null, `[${interaction.user.tag}] ${reason}`);
    return interaction.editReply({ embeds: [ok(tr('**{0}** has been unmuted.', target.tag))] });
  },
};
