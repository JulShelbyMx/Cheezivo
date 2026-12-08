// /softban — ban + immediate unban to wipe a member's recent messages
import { SlashCommandBuilder } from 'discord.js';
import { ok, err, modCheckError } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder().setName('softban').setDescription('Ban then unban a member to delete their recent messages').setDMPermission(false)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addIntegerOption(o => o.setName('days').setDescription('Days of messages to delete (1-7, default 1)').setMinValue(1).setMaxValue(7))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),
  async execute(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const user = interaction.options.getUser('user');
    const member = await interaction.guild.members.fetch(user.id).catch(() => null);
    const problem = modCheckError(interaction, member);
    if (problem) return interaction.editReply({ embeds: [err(problem)] });
    if (!member.bannable) return interaction.editReply({ embeds: [err(tr('I can\'t ban this member (higher role or same rank).'))] });
    const reason = `[${interaction.user.tag}] softban: ${interaction.options.getString('reason') ?? '—'}`;
    try {
      await interaction.guild.members.ban(user.id, { deleteMessageSeconds: (interaction.options.getInteger('days') ?? 1) * 86400, reason });
      await interaction.guild.members.unban(user.id, '[Cheezivo] softban');
      return interaction.editReply({ embeds: [ok(tr('**{0}** was softbanned: recent messages deleted, they can rejoin.', user.tag))] });
    } catch (e) { return interaction.editReply({ embeds: [err(tr('Discord refused: {0}', e.message))] }); }
  },
};
