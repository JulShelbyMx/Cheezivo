// src/commands/utilities/react.js
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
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
    .setName('react')
    .setDescription('React to a message with an emoji')
    .addStringOption(o => o.setName('message_id').setDescription('Message ID').setRequired(true))
    .addStringOption(o => o.setName('emoji').setDescription('Emoji to react with').setRequired(true)),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    const msgId = interaction.options.getString('message_id');
    const emoji = interaction.options.getString('emoji');
    const msg = await interaction.channel.messages.fetch(msgId).catch(() => null);
    if (!msg) return interaction.reply({ embeds: [err(tr('Message not found in this channel.'))], ephemeral: true });
    try {
      await msg.react(emoji);
      await interaction.reply({ content: tr('✅ Reacted!'), ephemeral: true });
    } catch {
      await interaction.reply({ embeds: [err(tr('Invalid emoji or I cannot use it.'))], ephemeral: true });
    }
  },
};
