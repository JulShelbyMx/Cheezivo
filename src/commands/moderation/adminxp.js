// src/commands/moderation/adminxp.js — Admin XP cheat commands
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { err, makeEmbed, Colors } from '../../utils/index.js';
import { getMember, Member, getGuild } from '../../models/index.js';
import { levelFromXp, xpInCurrentLevel, xpNeededForNext, progressBar } from '../../utils/levels.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageGuild')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

function xpEmbed(user, oldXp, newXp, oldLevel, newLevel, action, amount) {
  const level   = levelFromXp(newXp);
  const current = xpInCurrentLevel(newXp);
  const needed  = xpNeededForNext(newXp);
  const bar     = progressBar(current, needed, 14);

  const color = action === 'add' ? Colors.success : Colors.error;
  const icon  = action === 'add' ? '⬆️' : '⬇️';

  const embed = new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: user.username, iconURL: user.displayAvatarURL() })
    .setDescription(`${icon} **${amount.toLocaleString()} XP** ${action === 'add' ? 'added to' : 'removed from'} ${user.toString()}`)
    .addFields(
      { name: '⭐ XP',        value: `${oldXp.toLocaleString()} → **${newXp.toLocaleString()}**`, inline: true },
      { name: tr('🏆 Level'),     value: oldLevel !== newLevel ? `${oldLevel} → **${newLevel}** ${oldLevel < newLevel ? '🎉' : '📉'}` : `**${newLevel}**`, inline: true },
      { name: tr('📊 Progress'),  value: `\`${bar}\` ${current.toLocaleString()}/${needed.toLocaleString()}`, inline: false },
    )
    .setTimestamp();
  return embed;
}

export default {
  data: new SlashCommandBuilder()
    .setName('adminxp')
    .setDescription('Admin XP management')
    .addSubcommand(s => s
      .setName('give')
      .setDescription('Give XP to a user (no limit)')
      .addUserOption(o => o.setName('user').setDescription('Target user').setRequired(true))
      .addIntegerOption(o => o.setName('amount').setDescription('Amount of XP to give').setRequired(true).setMinValue(1)))
    .addSubcommand(s => s
      .setName('remove')
      .setDescription('Remove XP from a user')
      .addUserOption(o => o.setName('user').setDescription('Target user').setRequired(true))
      .addIntegerOption(o => o.setName('amount').setDescription('Amount of XP to remove').setRequired(true).setMinValue(1)))
    .addSubcommand(s => s
      .setName('set')
      .setDescription('Set a user\'s XP to an exact value')
      .addUserOption(o => o.setName('user').setDescription('Target user').setRequired(true))
      .addIntegerOption(o => o.setName('amount').setDescription('New XP value').setRequired(true).setMinValue(0)))
    .addSubcommand(s => s
      .setName('reset')
      .setDescription('Reset a user\'s XP and level to 0')
      .addUserOption(o => o.setName('user').setDescription('Target user').setRequired(true))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });

    const sub    = interaction.options.getSubcommand();
    const target = interaction.options.getUser('user');
    const amount = interaction.options.getInteger('amount') ?? 0;

    const memberData = await getMember(target.id, interaction.guild.id);
    const oldXp    = memberData.xp ?? 0;
    const oldLevel = memberData.level ?? 0;

    let newXp;
    if (sub === 'give')   newXp = oldXp + amount;
    if (sub === 'remove') newXp = Math.max(0, oldXp - amount);
    if (sub === 'set')    newXp = amount;
    if (sub === 'reset')  newXp = 0;

    const newLevel = levelFromXp(newXp);

    await Member.updateOne(
      { userId: target.id, guildId: interaction.guild.id },
      { $set: { xp: newXp, level: newLevel } }
    );

    if (sub === 'reset') {
      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.warn,
        description: tr('🔄 Reset **{0}**\'s XP and level to 0.', target.username),
      })] });
    }

    const action = (sub === 'give' || sub === 'set') ? 'add' : 'remove';
    const diff   = Math.abs(newXp - oldXp);
    return interaction.editReply({ embeds: [xpEmbed(target, oldXp, newXp, oldLevel, newLevel, action, diff)] });
  },
};
