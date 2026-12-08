// src/commands/moderation/sanctions.js
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild, TempAction } from '../../models/index.js';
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
    .setName('sanctions')
    .setDescription('View or remove active sanctions (temp bans/mutes)')
    .addSubcommand(s => s
      .setName('list')
      .setDescription('List active sanctions for a user')
      .addUserOption(o => o.setName('user').setDescription('User').setRequired(true)))
    .addSubcommand(s => s
      .setName('remove')
      .setDescription('Remove an active sanction')
      .addUserOption(o => o.setName('user').setDescription('User').setRequired(true))
      .addStringOption(o => o.setName('type').setDescription('Type').setRequired(true)
        .addChoices({ name: 'Temp Ban', value: 'ban' }, { name: 'Temp Mute', value: 'mute' }))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const sub    = interaction.options.getSubcommand();
    const target = interaction.options.getUser('user');

    if (sub === 'list') {
      const sanctions = await TempAction.find({ guildId: interaction.guild.id, userId: target.id });
      if (sanctions.length === 0) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('No active sanctions for **{0}**.', target.tag) })] });
      const list = sanctions.map(s => tr('**{0}** — expires <t:{1}:R>\nReason: {2}', s.type.toUpperCase(), Math.floor(s.expiresAt.getTime() / 1000), s.reason)).join('\n\n');
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('⚖️ Sanctions — {0}', target.tag), description: list })] });
    }

    if (sub === 'remove') {
      const type = interaction.options.getString('type');
      const deleted = await TempAction.findOneAndDelete({ guildId: interaction.guild.id, userId: target.id, type });
      if (!deleted) return interaction.editReply({ embeds: [err(tr('No active {0} found for **{1}**.', type, target.tag))] });
      if (type === 'ban') await interaction.guild.bans.remove(target.id).catch(() => {});
      if (type === 'mute') {
        const member = await interaction.guild.members.fetch(target.id).catch(() => null);
        if (member) await member.timeout(null).catch(() => {});
      }
      return interaction.editReply({ embeds: [ok(tr('{0} removed for **{1}**.', (type === 'ban' ? tr('Temp ban') : tr('Temp mute')), target.tag))] });
    }
  },
};
