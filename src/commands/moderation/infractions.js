// src/commands/moderation/infractions.js
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors, uid } from '../../utils/index.js';
import { getGuild, getMember } from '../../models/index.js';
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
    .setName('infractions')
    .setDescription('Manage member infractions (warns)')
    .addSubcommand(s => s
      .setName('list')
      .setDescription('List all infractions for a user')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
    .addSubcommand(s => s
      .setName('add')
      .setDescription('Add a manual infraction')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true)))
    .addSubcommand(s => s
      .setName('remove')
      .setDescription('Remove a specific infraction by ID')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addStringOption(o => o.setName('id').setDescription('Infraction ID').setRequired(true))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const sub    = interaction.options.getSubcommand();
    const target = interaction.options.getUser('user');
    const data   = await getMember(target.id, interaction.guild.id);

    if (sub === 'list') {
      if (data.warns.length === 0) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('**{0}** has no infractions.', target.tag) })] });
      const list = data.warns.map((w, i) => `**${i + 1}.** \`${w.id}\` — ${w.reason}\n<@${w.moderatorId}> • <t:${Math.floor(new Date(w.timestamp).getTime() / 1000)}:R>`).join('\n\n');
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('📋 Infractions — {0}', target.tag), description: list })] });
    }

    if (sub === 'add') {
      const reason = interaction.options.getString('reason');
      const warnId = uid();
      data.warns.push({ id: warnId, reason, moderatorId: interaction.user.id });
      await data.save();
      return interaction.editReply({ embeds: [ok(tr('Infraction added to **{0}**.\nID: `{1}`', target.tag, warnId))] });
    }

    if (sub === 'remove') {
      const id = interaction.options.getString('id');
      const before = data.warns.length;
      data.warns = data.warns.filter(w => w.id !== id);
      if (data.warns.length === before) return interaction.editReply({ embeds: [err(tr('Infraction `{0}` not found.', id))] });
      await data.save();
      return interaction.editReply({ embeds: [ok(tr('Infraction `{0}` removed from **{1}**.', id, target.tag))] });
    }
  },
};
