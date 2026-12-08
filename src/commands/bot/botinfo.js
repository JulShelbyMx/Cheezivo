// src/commands/bot/botinfo.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('botinfo')
    .setDescription('Display information about Cheezivo'),

  async execute(interaction) {
    const uptime = process.uptime();
    const d = Math.floor(uptime / 86400);
    const h = Math.floor((uptime % 86400) / 3600);
    const m = Math.floor((uptime % 3600) / 60);
    const uptimeStr = [d && `${d}d`, h && `${h}h`, `${m}m`].filter(Boolean).join(' ');

    const memUsed = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);

    const embed = new EmbedBuilder()
      .setColor(Colors.brand)
      .setAuthor({ name: tr('Cheezivo 🧀'), iconURL: interaction.client.user.displayAvatarURL() })
      .setThumbnail(interaction.client.user.displayAvatarURL({ size: 256 }))
      .addFields(
        { name: tr('📡 Uptime'),        value: uptimeStr,                                              inline: true },
        { name: tr('🏓 Ping'),          value: `${Math.round(interaction.client.ws.ping)}ms`,          inline: true },
        { name: tr('🌐 Servers'),       value: `${interaction.client.guilds.cache.size}`,               inline: true },
        { name: tr('👥 Users cached'),  value: `${interaction.client.users.cache.size}`,               inline: true },
        { name: tr('💾 Memory'),        value: `${memUsed} MB`,                                         inline: true },
        { name: tr('⚙️ Node.js'),       value: process.version,                                        inline: true },
        { name: tr('📦 discord.js'),    value: 'v14',                                                   inline: true },
        { name: tr('🏷️ Version'),       value: 'v2.0.0',                                               inline: true },
      )
      .setFooter({ text: tr('Cheezivo 🧀') })
      .setTimestamp();

    await interaction.reply({ embeds: [embed] });
  },
};
