// src/commands/interactions/leaderboard.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { Member } from '../../models/index.js';
import { levelFromXp } from '../../utils/levels.js';
import { Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const MEDALS = ['🥇', '🥈', '🥉'];

export default {
  data: new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription('Show the top XP leaderboard for this server')
    .addIntegerOption(o => o.setName('page').setDescription('Page number').setMinValue(1)),

  async execute(interaction) {
    await interaction.deferReply();

    const page    = (interaction.options.getInteger('page') ?? 1) - 1;
    const perPage = 10;

    const total = await Member.countDocuments({ guildId: interaction.guild.id, xp: { $gt: 0 } });
    const top   = await Member.find({ guildId: interaction.guild.id, xp: { $gt: 0 } })
      .sort({ xp: -1 })
      .skip(page * perPage)
      .limit(perPage);

    if (!top.length) return interaction.editReply({ embeds: [new EmbedBuilder()
      .setColor(Colors.muted)
      .setDescription(tr('No one has earned XP yet! Start chatting to climb the leaderboard.'))
    ]});

    const lines = [];
    for (let i = 0; i < top.length; i++) {
      const entry  = top[i];
      const pos    = page * perPage + i + 1;
      const prefix = MEDALS[pos - 1] ?? `\`#${pos}\``;
      let username = `\`${entry.userId}\``;
      try {
        const user = await interaction.client.users.fetch(entry.userId);
        username = user.username;
      } catch {}
      const level = levelFromXp(entry.xp ?? 0);
      lines.push(tr('{0} **{1}** — Lvl **{2}** • {3} XP', prefix, username, level, (entry.xp ?? 0).toLocaleString()));
    }

    const pages = Math.ceil(total / perPage);

    const embed = new EmbedBuilder()
      .setColor(Colors.brand)
      .setTitle(tr('🏆 {0} — Leaderboard', interaction.guild.name))
      .setThumbnail(interaction.guild.iconURL())
      .setDescription(lines.join('\n'))
      .setFooter({ text: tr('Page {0}/{1} • {2} ranked members', page + 1, pages || 1, total) })
      .setTimestamp();

    await interaction.editReply({ embeds: [embed] });
  },
};
