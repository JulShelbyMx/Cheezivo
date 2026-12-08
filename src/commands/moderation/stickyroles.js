// src/commands/moderation/stickyroles.js
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild, getMember } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageRoles')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('stickyroles')
    .setDescription('Roles that are re-applied when a member rejoins')
    .addSubcommand(s => s
      .setName('add')
      .setDescription('Add a sticky role to a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role to keep').setRequired(true)))
    .addSubcommand(s => s
      .setName('list')
      .setDescription('List sticky roles for a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
    .addSubcommand(s => s
      .setName('remove')
      .setDescription('Remove a sticky role')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)))
    .addSubcommand(s => s
      .setName('reset')
      .setDescription('Remove all sticky roles from a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const sub    = interaction.options.getSubcommand();
    const target = interaction.options.getUser('user');
    const data   = await getMember(target.id, interaction.guild.id);
    if (!data.stickyRoles) data.stickyRoles = [];

    if (sub === 'add') {
      const role = interaction.options.getRole('role');
      if (!data.stickyRoles.includes(role.id)) data.stickyRoles.push(role.id);
      data.markModified('stickyRoles'); await data.save();
      return interaction.editReply({ embeds: [ok(tr('<@&{0}> will now be re-applied to **{1}** when they rejoin.', role.id, target.tag))] });
    }
    if (sub === 'list') {
      if (!data.stickyRoles.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('No sticky roles for **{0}**.', target.tag) })] });
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('📌 Sticky Roles — {0}', target.tag), description: data.stickyRoles.map(r => `<@&${r}>`).join('\n') })] });
    }
    if (sub === 'remove') {
      const role = interaction.options.getRole('role');
      data.stickyRoles = data.stickyRoles.filter(r => r !== role.id);
      data.markModified('stickyRoles'); await data.save();
      return interaction.editReply({ embeds: [ok(tr('<@&{0}> removed from sticky roles of **{1}**.', role.id, target.tag))] });
    }
    if (sub === 'reset') {
      data.stickyRoles = [];
      data.markModified('stickyRoles'); await data.save();
      return interaction.editReply({ embeds: [ok(tr('All sticky roles removed from **{0}**.', target.tag))] });
    }
  },
};
