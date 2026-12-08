// /invite — links to add the bot / get support
import { SlashCommandBuilder } from 'discord.js';
import { makeEmbed, Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';
import { inviteUrl, linkButtons } from '../../handlers/joinCard.js';

export default {
  data: new SlashCommandBuilder().setName('invite').setDescription('Add Cheezivo to your server'),
  async execute(interaction) {
    return interaction.reply({ ephemeral: true, embeds: [makeEmbed({
      color: Colors.brand, title: tr('🧀 Add Cheezivo to your server'), thumbnail: interaction.client.user.displayAvatarURL({ size: 256 }),
      description: tr('Click the button below to invite Cheezivo. You need the **Manage Server** permission on the server you want to add it to.'),
    })], components: [linkButtons(interaction.client)] });
  },
};
