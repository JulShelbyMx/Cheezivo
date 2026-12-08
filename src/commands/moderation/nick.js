// /nick — change or reset a member's nickname
import { SlashCommandBuilder } from 'discord.js';
import { ok, err, modCheckError } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('nick').setDescription('Change or reset a member\'s nickname').setDMPermission(false)
    .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
    .addStringOption(o => o.setName('nickname').setDescription('New nickname (empty = reset)').setMaxLength(32)),
  async execute(interaction) {
    const member = await interaction.guild.members.fetch(interaction.options.getUser('user').id).catch(() => null);
    if (!member) return interaction.reply({ embeds: [err(tr('Member not found.'))], ephemeral: true });
    const problem = modCheckError(interaction, member);
    if (problem) return interaction.reply({ embeds: [err(problem)], ephemeral: true });
    const nickname = interaction.options.getString('nickname') || null;
    try {
      await member.setNickname(nickname, `[${interaction.user.tag}] /nick`);
      return interaction.reply({ embeds: [ok(nickname ? tr('Nickname of **{0}** set to **{1}**.', member.user.tag, nickname) : tr('Nickname of **{0}** reset.', member.user.tag))], ephemeral: true });
    } catch (e) {
      return interaction.reply({ embeds: [err(tr('Discord refused: {0}', e.message))], ephemeral: true });
    }
  },
};
