// /pin add | remove — pin / unpin a message by its ID or link
import { SlashCommandBuilder } from 'discord.js';
import { ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const opt = (s) => s.addStringOption(o => o.setName('message').setDescription('Message ID or link').setRequired(true));
export default {
  data: new SlashCommandBuilder().setName('pin').setDescription('Pin or unpin a message').setDMPermission(false)
    .addSubcommand(s => opt(s.setName('add').setDescription('Pin a message')))
    .addSubcommand(s => opt(s.setName('remove').setDescription('Unpin a message'))),
  async execute(interaction) {
    const id = interaction.options.getString('message').trim().split('/').pop();
    const msg = await interaction.channel.messages.fetch(id).catch(() => null);
    if (!msg) return interaction.reply({ embeds: [err(tr('Message not found in this channel.'))], ephemeral: true });
    try {
      if (interaction.options.getSubcommand() === 'add') await msg.pin(`[${interaction.user.tag}]`); else await msg.unpin(`[${interaction.user.tag}]`);
      return interaction.reply({ embeds: [ok(interaction.options.getSubcommand() === 'add' ? tr('📌 Message pinned.') : tr('Message unpinned.'))], ephemeral: true });
    } catch (e) { return interaction.reply({ embeds: [err(tr('Discord refused: {0}', e.message))], ephemeral: true }); }
  },
};
