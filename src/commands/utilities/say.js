// src/commands/utilities/say.js
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { err } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageMessages')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('say')
    .setDescription('Send a plain message as the bot')
    .addStringOption(o => o.setName('message').setDescription('Message to send').setRequired(true))
    .addChannelOption(o => o.setName('channel').setDescription('Channel to send to').addChannelTypes(ChannelType.GuildText)),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    const text    = interaction.options.getString('message');
    const channel = interaction.options.getChannel('channel') ?? interaction.channel;
    await channel.send(text);
    await interaction.reply({ content: tr('✅ Message sent!'), ephemeral: true });
  },
};
