// src/commands/interactions/suggest.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { err, Colors } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('suggest')
    .setDescription('Submit a suggestion')
    .addStringOption(o => o.setName('suggestion').setDescription('Your suggestion').setRequired(true))
    .addStringOption(o => o.setName('category').setDescription('Category (optional)')),

  async execute(interaction) {
    const cfg = await getGuild(interaction.guild.id);
    if (!cfg.suggestions?.enabled || !cfg.suggestions.channelId) {
      return interaction.reply({ embeds: [err(tr('Suggestions are not configured on this server.'))], ephemeral: true });
    }
    const ch = interaction.guild.channels.cache.get(cfg.suggestions.channelId);
    if (!ch) return interaction.reply({ embeds: [err(tr('Suggestion channel not found.'))], ephemeral: true });

    const text     = interaction.options.getString('suggestion');
    const category = interaction.options.getString('category');

    const embed = new EmbedBuilder()
      .setColor(Colors.brand)
      .setAuthor({ name: interaction.user.tag, iconURL: interaction.user.displayAvatarURL() })
      .setTitle(category ? tr('[{0}] Suggestion', category) : tr('Suggestion'))
      .setDescription(text)
      .setTimestamp();

    const msg = await ch.send({ embeds: [embed] });
    await msg.react('👍').catch(() => {});
    await msg.react('👎').catch(() => {});
    if (cfg.suggestions.threadEnabled ?? true) {
      await msg.startThread({ name: text.slice(0, 100), autoArchiveDuration: 1440 }).catch(() => {});
    }
    return interaction.reply({ content: tr('✅ Your suggestion has been submitted!'), ephemeral: true });
  },
};
