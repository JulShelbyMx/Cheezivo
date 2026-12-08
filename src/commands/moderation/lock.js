// /lock and /unlock — stop / allow @everyone from writing in a channel
import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const build = (name, desc) => new SlashCommandBuilder().setName(name).setDescription(desc).setDMPermission(false)
  .addChannelOption(o => o.setName('channel').setDescription('Channel (default: this one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
  .addStringOption(o => o.setName('reason').setDescription('Reason'));

async function toggle(interaction, lock) {
  const channel = interaction.options.getChannel('channel') ?? interaction.channel;
  const reason = interaction.options.getString('reason') ?? tr('No reason provided');
  try {
    await channel.permissionOverwrites.edit(interaction.guild.roles.everyone, { SendMessages: lock ? false : null }, { reason: `[${interaction.user.tag}] ${reason}` });
    return interaction.reply({ embeds: [ok(lock ? tr('🔒 {0} is now locked.', `<#${channel.id}>`) : tr('🔓 {0} is now unlocked.', `<#${channel.id}>`))] });
  } catch (e) {
    return interaction.reply({ embeds: [err(tr('Discord refused: {0}', e.message))], ephemeral: true });
  }
}

export const lock = { data: build('lock', 'Lock a channel (nobody can write)'), execute: i => toggle(i, true) };
export const unlock = { data: build('unlock', 'Unlock a channel'), execute: i => toggle(i, false) };
