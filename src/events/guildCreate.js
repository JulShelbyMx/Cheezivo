// src/events/guildCreate.js — greet a server when the bot is added.
import { PermissionFlagsBits, ChannelType } from 'discord.js';
import { getGuild } from '../models/index.js';
import { buildJoinMessage } from '../handlers/joinCard.js';

export default {
  name: 'guildCreate',
  async execute(guild, client) {
    console.log(`[Join] Added to ${guild.name} (${guild.id}) — ${guild.memberCount} members`);
    const cfg = await getGuild(guild.id).catch(() => null);
    const payload = buildJoinMessage(client, cfg?.language ?? 'EN');

    const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
    const canSend = (ch) => ch?.type === ChannelType.GuildText && me
      && ch.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]);

    const channel = [guild.systemChannel, ...guild.channels.cache.filter(c => c.type === ChannelType.GuildText).sort((a, b) => a.position - b.position).values()]
      .find(canSend);
    if (channel) return channel.send(payload).catch(e => console.warn('[Join] send failed:', e.message));

    // No channel we can talk in → DM the server owner instead
    const owner = await guild.fetchOwner().catch(() => null);
    owner?.send(payload).catch(() => {});
  },
};
