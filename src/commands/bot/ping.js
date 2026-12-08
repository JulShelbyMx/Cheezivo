// src/commands/bot/ping.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

function latencyColor(ms) {
  if (ms < 100) return Colors.success;
  if (ms < 250) return Colors.warn;
  return Colors.error;
}

export default {
  data: new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check the bot latency'),

  async execute(interaction) {
    const sent = await interaction.reply({ content: tr('🏓 Measuring...'), fetchReply: true });
    const latency = sent.createdTimestamp - interaction.createdTimestamp;
    const api = Math.round(interaction.client.ws.ping);

    const embed = new EmbedBuilder()
      .setColor(latencyColor(latency))
      .setTitle(tr('🏓 Pong!'))
      .addFields(
        { name: tr('💬 Bot Latency'), value: `\`${latency}ms\``, inline: true },
        { name: tr('🌐 API Latency'), value: `\`${api}ms\``,     inline: true },
      )
      .setTimestamp();

    await interaction.editReply({ content: null, embeds: [embed] });
  },
};
