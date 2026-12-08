// src/commands/moderation/temprole.js
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors, parseDuration, humanDuration } from '../../utils/index.js';
import { getGuild, TempAction } from '../../models/index.js';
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
    .setName('temprole')
    .setDescription('Manage temporary roles')
    .addSubcommand(s => s
      .setName('add')
      .setDescription('Add a temporary role to a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true))
      .addStringOption(o => o.setName('duration').setDescription('Duration (e.g. 1h, 7d)').setRequired(true)))
    .addSubcommand(s => s
      .setName('list')
      .setDescription('List active temp roles for a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
    .addSubcommand(s => s
      .setName('remove')
      .setDescription('Remove a temp role from a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)))
    .addSubcommand(s => s
      .setName('reset')
      .setDescription('Remove all temp roles from a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const sub    = interaction.options.getSubcommand();
    const target = interaction.options.getUser('user');
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);

    if (sub === 'add') {
      const role     = interaction.options.getRole('role');
      const durStr   = interaction.options.getString('duration');
      const duration = parseDuration(durStr);
      if (!duration) return interaction.editReply({ embeds: [err(tr('Invalid duration.'))] });
      if (!member) return interaction.editReply({ embeds: [err(tr('Member not found.'))] });
      await member.roles.add(role).catch(() => {});
      const expiresAt = new Date(Date.now() + duration);
      await TempAction.create({ guildId: interaction.guild.id, userId: target.id, type: 'temprole', roleId: role.id, expiresAt, moderatorId: interaction.user.id, reason: tr('Temp role: {0}', role.name) });
      setTimeout(async () => { await member.roles.remove(role).catch(() => {}); }, duration);
      return interaction.editReply({ embeds: [ok(tr('<@&{0}> added to **{1}** for **{2}**.', role.id, target.tag, humanDuration(duration)))] });
    }

    if (sub === 'list') {
      const rows = await TempAction.find({ guildId: interaction.guild.id, userId: target.id, type: 'temprole' });
      if (!rows.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('No temp roles.') })] });
      const list = rows.map(r => `<@&${r.roleId}> — expires <t:${Math.floor(r.expiresAt.getTime() / 1000)}:R>`).join('\n');
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('⏳ Temp Roles — {0}', target.tag), description: list })] });
    }

    if (sub === 'remove') {
      const role = interaction.options.getRole('role');
      if (member) await member.roles.remove(role).catch(() => {});
      await TempAction.deleteOne({ guildId: interaction.guild.id, userId: target.id, type: 'temprole', roleId: role.id });
      return interaction.editReply({ embeds: [ok(tr('<@&{0}> removed from **{1}**.', role.id, target.tag))] });
    }

    if (sub === 'reset') {
      const rows = await TempAction.find({ guildId: interaction.guild.id, userId: target.id, type: 'temprole' });
      for (const r of rows) { if (member) await member.roles.remove(r.roleId).catch(() => {}); }
      await TempAction.deleteMany({ guildId: interaction.guild.id, userId: target.id, type: 'temprole' });
      return interaction.editReply({ embeds: [ok(tr('All temp roles removed from **{0}**.', target.tag))] });
    }
  },
};
