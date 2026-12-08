// src/events/voiceState.js
import { logEventOn } from '../utils/logEvents.js';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { getGuild, TempChannel } from '../models/index.js';
import { tr } from '../utils/lang.js';
import { onVoiceState as musicVoiceState } from '../handlers/music.js';

export default {
  name: 'voiceStateUpdate',
  async execute(oldState, newState) {
    const guild = newState.guild ?? oldState.guild;
    try { musicVoiceState(oldState, newState); } catch (e) { console.error('[Listen] voice state', e.message); }
    const cfg = await getGuild(guild.id);

    // ─── User joined a trigger channel → create temp channel ────────────────
    if (newState.channelId && cfg.autoChannels?.length > 0) {
      const trigger = cfg.autoChannels.find(ac => ac.triggerId === newState.channelId);
      if (trigger) {
        const member = newState.member;
        const { localizeDefault } = await import('../utils/defaults.js'); const { langOfGuild } = await import('../utils/lang.js');
        const name = localizeDefault(trigger.nameTemplate, 'tempVoice', await langOfGuild(guild.id))
          .replace('{user}', member.displayName)
          .replace('{username}', member.user.username);
        try {
          const created = await guild.channels.create({
            name,
            type: ChannelType.GuildVoice,
            parent: trigger.categoryId ?? newState.channel?.parentId,
            userLimit: trigger.userLimit ?? 0,
            permissionOverwrites: [{
              id: member.id,
              allow: [PermissionFlagsBits.ManageChannels, PermissionFlagsBits.MoveMembers, PermissionFlagsBits.MuteMembers],
            }],
          });
          await member.voice.setChannel(created).catch(() => {});
          await TempChannel.create({ guildId: guild.id, channelId: created.id, ownerId: member.id, triggerId: trigger.triggerId });
        } catch (e) {
          console.error('[AutoChannel] create error:', e.message);
        }
      }
    }

    // ─── User left a temp channel → delete if empty ───────────────────────────
    if (oldState.channelId) {
      const temp = await TempChannel.findOne({ guildId: guild.id, channelId: oldState.channelId });
      if (temp) {
        const ch = guild.channels.cache.get(oldState.channelId);
        if (ch && ch.members.size === 0) {
          await ch.delete('[Cheezivo] Temp channel empty').catch(() => {});
          await temp.deleteOne();
        }
      }
    }

    // ─── Voice logs ───────────────────────────────────────────────────────────
    const member = newState.member ?? oldState.member;
    if (!member || member.user.bot) return;
    if (!logEventOn(cfg, 'voiceUpdate')) return;

    const { makeEmbed, Colors } = await import('../utils/index.js');
    const logCh = guild.channels.cache.get(cfg.logs.channelId);
    if (!logCh) return;

    let desc = '';
    if (!oldState.channelId && newState.channelId)
      desc = `🔊 **${member.user.tag}** joined <#${newState.channelId}>`;
    else if (oldState.channelId && !newState.channelId)
      desc = `🔇 **${member.user.tag}** left <#${oldState.channelId}>`;
    else if (oldState.channelId !== newState.channelId)
      desc = tr('🔀 **{0}** moved from <#{1}> → <#{2}>', member.user.tag, oldState.channelId, newState.channelId);

    if (desc) await logCh.send({ embeds: [makeEmbed({ color: Colors.info, description: desc })] }).catch(() => {});
  },
};
