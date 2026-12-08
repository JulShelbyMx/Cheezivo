// src/commands/moderation/warn.js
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
    .setName('warn')
    .setDescription('Warn a member')
    .addUserOption(o => o.setName('user').setDescription('Member to warn').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason').setRequired(true)),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const target = interaction.options.getUser('user');
    const reason = interaction.options.getString('reason');
    const data = await getMember(target.id, interaction.guild.id);
    const warnId = uid();
    data.warns.push({ id: warnId, reason, moderatorId: interaction.user.id });
    await data.save();

    target.send(tr('⚠️ You have been warned in **{0}**.\nReason: {1}', interaction.guild.name, reason)).catch(() => {});
    return interaction.editReply({ embeds: [ok(tr('**{0}** warned.\nReason: {1}\nTotal warns: **{2}**\nID: `{3}`', target.tag, reason, data.warns.length, warnId))] });
  },
};
