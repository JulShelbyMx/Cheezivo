// src/commands/conversation/slowmode.js
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { ok, err } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageChannels')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('slowmode')
    .setDescription('Set or remove slowmode on a channel')
    .addIntegerOption(o => o.setName('seconds').setDescription('Slowmode delay in seconds (0 to disable)').setRequired(true).setMinValue(0).setMaxValue(21600))
    .addChannelOption(o => o.setName('channel').setDescription('Channel (default: current)').addChannelTypes(ChannelType.GuildText)),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    const seconds = interaction.options.getInteger('seconds');
    const channel = interaction.options.getChannel('channel') ?? interaction.channel;
    await channel.setRateLimitPerUser(seconds);
    if (seconds === 0) return interaction.reply({ embeds: [ok(tr('Slowmode disabled in <#{0}>.', channel.id))], ephemeral: true });
    const human = seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : seconds >= 60 ? `${Math.floor(seconds / 60)}m` : `${seconds}s`;
    return interaction.reply({ embeds: [ok(tr('Slowmode set to **{0}** in <#{1}>.', human, channel.id))], ephemeral: true });
  },
};
