// src/commands/interactions/rank.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { getMember, Member } from '../../models/index.js';
import { levelFromXp, xpInCurrentLevel, xpNeededForNext, progressBar, totalXpForLevel } from '../../utils/levels.js';
import { Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('rank')
    .setDescription('See your level and XP rank')
    .addUserOption(o => o.setName('user').setDescription('User to check (default: yourself)')),

  async execute(interaction) {
    const target = interaction.options.getUser('user') ?? interaction.user;
    const memberData = await getMember(target.id, interaction.guild.id);

    const totalXp  = memberData.xp ?? 0;
    const level    = levelFromXp(totalXp);
    const current  = xpInCurrentLevel(totalXp);
    const needed   = xpNeededForNext(totalXp);
    const bar      = progressBar(current, needed, 16);

    // Server rank (position by XP)
    const rank = await Member.countDocuments({
      guildId: interaction.guild.id,
      xp: { $gt: totalXp },
    }) + 1;

    const embed = new EmbedBuilder()
      .setColor(Colors.brand)
      .setAuthor({ name: target.username, iconURL: target.displayAvatarURL() })
      .setThumbnail(target.displayAvatarURL({ size: 256 }))
      .addFields(
        { name: tr('🏆 Level'),       value: `**${level}**`, inline: true },
        { name: tr('🥇 Server Rank'), value: `**#${rank}**`, inline: true },
        { name: tr('⭐ Total XP'),    value: `**${totalXp.toLocaleString()}**`, inline: true },
        { name: tr('📊 Progress'),    value: `\`${bar}\`\n${current.toLocaleString()} / ${needed.toLocaleString()} XP`, inline: false },
      )
      .setFooter({ text: tr('{0} XP to level {1}', needed - current, level + 1) })
      .setTimestamp();

    await interaction.reply({ embeds: [embed] });
  },
};
