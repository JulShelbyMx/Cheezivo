// src/commands/utilities/avatar.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { Colors } from '../../utils/index.js';

export default {
  data: new SlashCommandBuilder()
    .setName('avatar')
    .setDescription("Show a user's avatar")
    .addUserOption(o => o.setName('user').setDescription('User (default: yourself)')),

  async execute(interaction) {
    const user = interaction.options.getUser('user') ?? interaction.user;
    const url = user.displayAvatarURL({ size: 1024 });
    await interaction.reply({ embeds: [new EmbedBuilder()
      .setColor(Colors.brand)
      .setTitle(`${user.username}'s avatar`)
      .setImage(url)
      .setURL(url),
    ]});
  },
};
