// src/commands/utilities/banner.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { makeEmbed, Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('banner')
    .setDescription("Show a user's banner or the server banner")
    .addUserOption(o => o.setName('user').setDescription('User (leave empty for server banner)')),

  async execute(interaction) {
    const user = interaction.options.getUser('user');

    if (user) {
      const fetched = await user.fetch().catch(() => null);
      const bannerUrl = fetched?.bannerURL({ size: 1024 });
      if (!bannerUrl) return interaction.reply({ embeds: [makeEmbed({ color: Colors.muted, description: tr('**{0}** has no banner.', user.username) })], ephemeral: true });
      return interaction.reply({ embeds: [new EmbedBuilder()
        .setColor(Colors.brand)
        .setTitle(`${user.username}'s banner`)
        .setImage(bannerUrl)
        .setURL(bannerUrl),
      ]});
    }

    // Server banner
    const guild = interaction.guild;
    const bannerUrl = guild.bannerURL({ size: 1024 });
    if (!bannerUrl) return interaction.reply({ embeds: [makeEmbed({ color: Colors.muted, description: tr('This server has no banner.') })], ephemeral: true });
    return interaction.reply({ embeds: [new EmbedBuilder()
      .setColor(Colors.brand)
      .setTitle(tr('{0} — Server Banner', guild.name))
      .setImage(bannerUrl)
      .setURL(bannerUrl),
    ]});
  },
};
