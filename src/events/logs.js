// src/events/logs.js — Comprehensive logging system
import { AuditLogEvent } from 'discord.js';
import { getGuild } from '../models/index.js';
import { makeEmbed, Colors } from '../utils/index.js';
import { tr, enterGuildLang } from '../utils/lang.js';
import { logEventOn } from '../utils/logEvents.js';

// ── Helper: get log channel if event is enabled ────────────────────────────────
async function getLogChannel(guild, eventKey) {
  const cfg = await getGuild(guild.id);
  if (!logEventOn(cfg, eventKey)) return null;
  return guild.channels.cache.get(cfg.logs.channelId) ?? null;
}

async function log(guild, eventKey, embedData) {
  const ch = await getLogChannel(guild, eventKey);
  if (!ch) return;
  await ch.send({ embeds: [makeEmbed(embedData)] }).catch(() => {});
}

async function fetchAudit(guild, type, targetId) {
  await new Promise(r => setTimeout(r, 1500));
  try {
    const logs = await guild.fetchAuditLogs({ type, limit: 5 });
    return logs.entries.find(e => {
      return Date.now() - e.createdTimestamp < 6000 &&
             (!targetId || e.target?.id === targetId);
    }) ?? null;
  } catch { return null; }
}

// ══════════════════════════════════════════════════════
// MESSAGES
// ══════════════════════════════════════════════════════

const messageDelete = {
  name: 'messageDelete',
  async execute(message) {
    if (!message.guild || message.author?.bot) return;
    await log(message.guild, 'messageDelete', {
      color: Colors.error, title: tr('🗑️ Message Deleted'),
      fields: [
        { name: tr('Author'),  value: message.author ? `<@${message.author.id}> \`${message.author.tag}\`` : tr('Unknown'), inline: true },
        { name: tr('Channel'), value: `<#${message.channel.id}>`, inline: true },
        { name: tr('Content'), value: message.content?.slice(0, 1000) || tr('*No content / embed / attachment*') },
      ],
    });
  },
};

const messageBulkDelete = {
  name: 'messageDeleteBulk',
  async execute(messages, channel) {
    if (!channel.guild) return;
    await log(channel.guild, 'messageBulkDelete', {
      color: Colors.error, title: tr('🗑️ Bulk Delete'),
      fields: [
        { name: tr('Channel'),  value: `<#${channel.id}>`, inline: true },
        { name: tr('Messages'), value: tr('**{0}** messages deleted', messages.size), inline: true },
      ],
    });
  },
};

const messageUpdate = {
  name: 'messageUpdate',
  async execute(oldMsg, newMsg) {
    if (!newMsg.guild || newMsg.author?.bot) return;
    if (oldMsg.content === newMsg.content) return;
    await log(newMsg.guild, 'messageEdit', {
      color: Colors.warn, title: tr('✏️ Message Edited'),
      fields: [
        { name: tr('Author'),  value: `<@${newMsg.author.id}>`, inline: true },
        { name: tr('Channel'), value: `<#${newMsg.channel.id}>`, inline: true },
        { name: tr('Link'),    value: tr('[Jump to message]({0})', newMsg.url), inline: true },
        { name: tr('Before'),  value: oldMsg.content?.slice(0, 500) || tr('*Unknown*') },
        { name: tr('After'),   value: newMsg.content?.slice(0, 500) || tr('*Empty*') },
      ],
    });
  },
};

// ══════════════════════════════════════════════════════
// MEMBERS
// ══════════════════════════════════════════════════════

const memberLeave = {
  name: 'guildMemberRemove',
  async execute(member) {
    const cfg = await getGuild(member.guild.id);

    // Log member leave
    if (logEventOn(cfg, 'memberLeave')) {
      const ch = member.guild.channels.cache.get(cfg.logs.channelId);
      if (ch) await ch.send({ embeds: [makeEmbed({
        color: Colors.error, title: tr('🚪 Member Left'),
        thumbnail: member.user.displayAvatarURL(),
        fields: [
          { name: tr('User'),   value: `<@${member.id}> \`${member.user.tag}\``, inline: true },
          { name: 'ID',     value: member.id, inline: true },
          { name: tr('Joined'), value: member.joinedAt ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>` : tr('Unknown'), inline: true },
          { name: tr('Roles'),  value: member.roles.cache.filter(r => r.id !== member.guild.id).map(r => `<@&${r.id}>`).join(' ') || tr('None') },
        ],
      })] }).catch(() => {});
    }

    // Goodbye message
    const g = cfg.goodbye;
    if (!g?.enabled || !g.channelId) return;
    const ch = member.guild.channels.cache.get(g.channelId);
    if (!ch) return;
    const { applyVars } = await import('../utils/index.js');
    const vars = { user: member.user.username, username: member.user.username, tag: member.user.tag, server: member.guild.name, memberCount: member.guild.memberCount };
    const { localizeDefault } = await import('../utils/defaults.js'); const { langOfGuild } = await import('../utils/lang.js');
    const text = applyVars(localizeDefault(g.message, 'goodbye', await langOfGuild(member.guild.id)), vars);
    if (g.embedEnabled) {
      await ch.send({ embeds: [makeEmbed({ color: g.embedColor ?? '#ED4245', description: text })] }).catch(() => {});
    } else {
      await ch.send(text).catch(() => {});
    }
  },
};

const memberUpdate = {
  name: 'guildMemberUpdate',
  async execute(oldMember, newMember) {
    const cfg = await getGuild(newMember.guild.id);
    if (!cfg.logs?.enabled || !cfg.logs.channelId) return;
    const ch = newMember.guild.channels.cache.get(cfg.logs.channelId);
    if (!ch) return;

    const oldRoles = oldMember.roles.cache;
    const newRoles = newMember.roles.cache;
    const added    = newRoles.filter(r => !oldRoles.has(r.id) && r.id !== newMember.guild.id);
    const removed  = oldRoles.filter(r => !newRoles.has(r.id) && r.id !== newMember.guild.id);

    // Role added
    if (added.size > 0 && logEventOn(cfg, 'roleGiven')) {
      await ch.send({ embeds: [makeEmbed({
        color: Colors.success, title: tr('🎭 Role Added'),
        fields: [
          { name: tr('Member'), value: `<@${newMember.id}> \`${newMember.user.tag}\``, inline: true },
          { name: tr('Role'),   value: added.map(r => `<@&${r.id}>`).join(' '), inline: true },
        ],
      })] }).catch(() => {});
    }

    // Role removed
    if (removed.size > 0 && logEventOn(cfg, 'roleRemoved')) {
      await ch.send({ embeds: [makeEmbed({
        color: Colors.error, title: tr('🎭 Role Removed'),
        fields: [
          { name: tr('Member'), value: `<@${newMember.id}> \`${newMember.user.tag}\``, inline: true },
          { name: tr('Role'),   value: removed.map(r => `<@&${r.id}>`).join(' '), inline: true },
        ],
      })] }).catch(() => {});
    }

    // Nickname change
    if (oldMember.nickname !== newMember.nickname && logEventOn(cfg, 'memberNick')) {
      await ch.send({ embeds: [makeEmbed({
        color: Colors.info, title: tr('✏️ Nickname Changed'),
        fields: [
          { name: tr('Member'), value: `<@${newMember.id}>`, inline: true },
          { name: tr('Before'), value: oldMember.nickname || tr('*None*'), inline: true },
          { name: tr('After'),  value: newMember.nickname || tr('*None*'), inline: true },
        ],
      })] }).catch(() => {});
    }

    // Timeout added
    const wasTimedOut = !oldMember.communicationDisabledUntil;
    const isTimedOut  = newMember.communicationDisabledUntil && new Date(newMember.communicationDisabledUntil) > new Date();
    if (wasTimedOut && isTimedOut && logEventOn(cfg, 'memberTimeout')) {
      const entry = await fetchAudit(newMember.guild, AuditLogEvent.MemberUpdate, newMember.id);
      await ch.send({ embeds: [makeEmbed({
        color: Colors.warn, title: tr('🔇 Member Timed Out'),
        fields: [
          { name: tr('Member'),    value: `<@${newMember.id}> \`${newMember.user.tag}\``, inline: true },
          { name: tr('Until'),     value: `<t:${Math.floor(new Date(newMember.communicationDisabledUntil).getTime() / 1000)}:R>`, inline: true },
          { name: tr('Moderator'), value: entry?.executor ? `<@${entry.executor.id}>` : tr('Unknown'), inline: true },
          { name: tr('Reason'),    value: entry?.reason || tr('No reason provided') },
        ],
      })] }).catch(() => {});
    }

    // Timeout removed
    const hadTimeout = oldMember.communicationDisabledUntil && new Date(oldMember.communicationDisabledUntil) > new Date();
    const noTimeout  = !newMember.communicationDisabledUntil || new Date(newMember.communicationDisabledUntil) <= new Date();
    if (hadTimeout && noTimeout && logEventOn(cfg, 'memberUntimeout')) {
      await ch.send({ embeds: [makeEmbed({
        color: Colors.success, title: tr('🔊 Timeout Removed'),
        fields: [{ name: tr('Member'), value: `<@${newMember.id}> \`${newMember.user.tag}\``, inline: true }],
      })] }).catch(() => {});
    }
  },
};

// ══════════════════════════════════════════════════════
// MODERATION
// ══════════════════════════════════════════════════════

const guildBanAdd = {
  name: 'guildBanAdd',
  async execute(ban) {
    const entry = await fetchAudit(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
    await log(ban.guild, 'memberBan', {
      color: Colors.error, title: tr('🔨 Member Banned'),
      thumbnail: ban.user.displayAvatarURL(),
      fields: [
        { name: tr('User'),      value: `<@${ban.user.id}> \`${ban.user.tag}\``, inline: true },
        { name: 'ID',        value: ban.user.id, inline: true },
        { name: tr('Moderator'), value: entry?.executor ? `<@${entry.executor.id}>` : tr('Unknown'), inline: true },
        { name: tr('Reason'),    value: entry?.reason || ban.reason || tr('No reason provided') },
      ],
    });
  },
};

const guildBanRemove = {
  name: 'guildBanRemove',
  async execute(ban) {
    const entry = await fetchAudit(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
    await log(ban.guild, 'memberUnban', {
      color: Colors.success, title: tr('✅ Member Unbanned'),
      fields: [
        { name: tr('User'),      value: `<@${ban.user.id}> \`${ban.user.tag}\``, inline: true },
        { name: tr('Moderator'), value: entry?.executor ? `<@${entry.executor.id}>` : tr('Unknown'), inline: true },
      ],
    });
  },
};

// ══════════════════════════════════════════════════════
// INVITES
// ══════════════════════════════════════════════════════

const inviteCreate = {
  name: 'inviteCreate',
  async execute(invite) {
    await log(invite.guild, 'inviteCreate', {
      color: Colors.info, title: tr('📨 Invite Created'),
      fields: [
        { name: tr('Code'),       value: `\`${invite.code}\``, inline: true },
        { name: tr('Channel'),    value: invite.channel ? `<#${invite.channel.id}>` : tr('Unknown'), inline: true },
        { name: tr('Created by'), value: invite.inviter ? `<@${invite.inviter.id}>` : tr('Unknown'), inline: true },
        { name: tr('Max uses'),   value: invite.maxUses ? `${invite.maxUses}` : tr('Unlimited'), inline: true },
        { name: tr('Expires'),    value: invite.expiresAt ? `<t:${Math.floor(invite.expiresTimestamp / 1000)}:R>` : tr('Never'), inline: true },
        { name: 'URL',        value: invite.url },
      ],
    });
  },
};

const inviteDelete = {
  name: 'inviteDelete',
  async execute(invite) {
    await log(invite.guild, 'inviteDelete', {
      color: Colors.error, title: tr('🗑️ Invite Deleted'),
      fields: [
        { name: tr('Code'),    value: `\`${invite.code}\``, inline: true },
        { name: tr('Channel'), value: invite.channel ? `<#${invite.channel.id}>` : tr('Unknown'), inline: true },
      ],
    });
  },
};

// ══════════════════════════════════════════════════════
// CHANNELS & ROLES
// ══════════════════════════════════════════════════════

const channelCreate = {
  name: 'channelCreate',
  async execute(channel) {
    if (!channel.guild) return;
    const entry = await fetchAudit(channel.guild, AuditLogEvent.ChannelCreate, channel.id);
    const typeNames = { 0: tr('Text'), 2: tr('Voice'), 4: tr('Category'), 5: tr('Announcement'), 13: tr('Stage'), 15: tr('Forum'), 16: tr('Media') };
    await log(channel.guild, 'channelCreate', {
      color: Colors.success, title: tr('📁 Channel Created'),
      fields: [
        { name: tr('Channel'),    value: `<#${channel.id}> \`${channel.name}\``, inline: true },
        { name: tr('Type'),       value: typeNames[channel.type] ?? tr('Unknown'), inline: true },
        { name: tr('Created by'), value: entry?.executor ? `<@${entry.executor.id}>` : tr('Unknown'), inline: true },
      ],
    });
  },
};

const channelDelete = {
  name: 'channelDelete',
  async execute(channel) {
    if (!channel.guild) return;
    const entry = await fetchAudit(channel.guild, AuditLogEvent.ChannelDelete, channel.id);
    await log(channel.guild, 'channelDelete', {
      color: Colors.error, title: tr('📁 Channel Deleted'),
      fields: [
        { name: tr('Name'),       value: `\`#${channel.name}\``, inline: true },
        { name: tr('Deleted by'), value: entry?.executor ? `<@${entry.executor.id}>` : tr('Unknown'), inline: true },
      ],
    });
  },
};

const roleCreate = {
  name: 'roleCreate',
  async execute(role) {
    const entry = await fetchAudit(role.guild, AuditLogEvent.RoleCreate, role.id);
    await log(role.guild, 'roleCreate', {
      color: Colors.success, title: tr('🎭 Role Created'),
      fields: [
        { name: tr('Role'),       value: `<@&${role.id}> \`${role.name}\``, inline: true },
        { name: tr('Created by'), value: entry?.executor ? `<@${entry.executor.id}>` : tr('Unknown'), inline: true },
      ],
    });
  },
};

const roleDelete = {
  name: 'roleDelete',
  async execute(role) {
    const entry = await fetchAudit(role.guild, AuditLogEvent.RoleDelete, role.id);
    await log(role.guild, 'roleDelete', {
      color: Colors.error, title: tr('🎭 Role Deleted'),
      fields: [
        { name: tr('Role'),       value: `\`${role.name}\``, inline: true },
        { name: tr('Deleted by'), value: entry?.executor ? `<@${entry.executor.id}>` : tr('Unknown'), inline: true },
      ],
    });
  },
};

// ══════════════════════════════════════════════════════
// WEBHOOKS
// ══════════════════════════════════════════════════════

const webhookUpdate = {
  name: 'webhookUpdate',
  async execute(channel) {
    const cfg = await getGuild(channel.guild.id);
    if (!logEventOn(cfg, 'webhookCreate')) return;
    const ch = channel.guild.channels.cache.get(cfg.logs.channelId);
    if (!ch) return;

    await new Promise(r => setTimeout(r, 1500));
    const [createLog, deleteLog] = await Promise.all([
      channel.guild.fetchAuditLogs({ type: AuditLogEvent.WebhookCreate, limit: 1 }).catch(() => null),
      channel.guild.fetchAuditLogs({ type: AuditLogEvent.WebhookDelete, limit: 1 }).catch(() => null),
    ]);

    const created = createLog?.entries.first();
    const deleted = deleteLog?.entries.first();

    if (created && Date.now() - created.createdTimestamp < 3000) {
      await ch.send({ embeds: [makeEmbed({
        color: Colors.success, title: tr('🔗 Webhook Created'),
        fields: [
          { name: tr('Name'),       value: created.target?.name ?? tr('Unknown'), inline: true },
          { name: tr('Channel'),    value: `<#${channel.id}>`, inline: true },
          { name: tr('Created by'), value: created.executor ? `<@${created.executor.id}>` : tr('Unknown'), inline: true },
        ],
      })] }).catch(() => {});
    } else if (deleted && Date.now() - deleted.createdTimestamp < 3000) {
      await ch.send({ embeds: [makeEmbed({
        color: Colors.error, title: tr('🔗 Webhook Deleted'),
        fields: [
          { name: tr('Name'),       value: deleted.target?.name ?? tr('Unknown'), inline: true },
          { name: tr('Channel'),    value: `<#${channel.id}>`, inline: true },
          { name: tr('Deleted by'), value: deleted.executor ? `<@${deleted.executor.id}>` : tr('Unknown'), inline: true },
        ],
      })] }).catch(() => {});
    }
  },
};

// ══════════════════════════════════════════════════════
// VOICE
// ══════════════════════════════════════════════════════

const voiceStateUpdate = {
  name: 'voiceStateUpdate',
  async execute(oldState, newState) {
    const member = newState.member;
    if (!member || member.user.bot) return;
    const cfg = await getGuild(newState.guild.id);
    if (!logEventOn(cfg, 'voiceUpdate')) return;
    const ch = newState.guild.channels.cache.get(cfg.logs.channelId);
    if (!ch) return;

    if (!oldState.channelId && newState.channelId) {
      await ch.send({ embeds: [makeEmbed({ color: Colors.success, title: tr('🔊 Joined Voice'),
        fields: [{ name: tr('Member'), value: `<@${member.id}>`, inline: true }, { name: tr('Channel'), value: `<#${newState.channelId}>`, inline: true }],
      })] }).catch(() => {});
    } else if (oldState.channelId && !newState.channelId) {
      await ch.send({ embeds: [makeEmbed({ color: Colors.error, title: tr('🔇 Left Voice'),
        fields: [{ name: tr('Member'), value: `<@${member.id}>`, inline: true }, { name: tr('Channel'), value: `<#${oldState.channelId}>`, inline: true }],
      })] }).catch(() => {});
    } else if (oldState.channelId !== newState.channelId) {
      await ch.send({ embeds: [makeEmbed({ color: Colors.warn, title: tr('🔀 Switched Voice'),
        fields: [{ name: tr('Member'), value: `<@${member.id}>`, inline: true }, { name: tr('From'), value: `<#${oldState.channelId}>`, inline: true }, { name: 'To', value: `<#${newState.channelId}>`, inline: true }],
      })] }).catch(() => {});
    }
  },
};

// ══════════════════════════════════════════════════════
// USER UPDATE (avatar change)
// ══════════════════════════════════════════════════════

const userUpdate = {
  name: 'userUpdate',
  async execute(oldUser, newUser) {
    const oldAvatar = oldUser.displayAvatarURL({ size: 256 });
    const newAvatar = newUser.displayAvatarURL({ size: 256 });
    if (oldAvatar === newAvatar) return;

    // Find all mutual guilds where this user is a member
    const guilds = newUser.client.guilds.cache.filter(g => g.members.cache.has(newUser.id));

    for (const guild of guilds.values()) {
      const cfg = await getGuild(guild.id);
      await enterGuildLang(guild.id);
      if (!logEventOn(cfg, 'avatarChange')) continue;
      const ch = guild.channels.cache.get(cfg.logs.channelId);
      if (!ch) continue;

      await ch.send({ embeds: [makeEmbed({
        color: Colors.info,
        title: tr('🖼️ Avatar Changed'),
        description: tr('<@{0}> `{1}` updated their avatar.', newUser.id, newUser.tag),
        fields: [
          { name: tr('Before'), value: tr('[View old avatar]({0})', oldAvatar), inline: true },
          { name: tr('After'),  value: tr('[View new avatar]({0})', newAvatar), inline: true },
        ],
        image: newAvatar,
      })] }).catch(() => {});
    }
  },
};


// ══════════════════════════════════════════════════════
// SERVER CHANGES (name, icon, banner, etc.)
// ══════════════════════════════════════════════════════

const guildUpdate = {
  name: 'guildUpdate',
  async execute(oldGuild, newGuild) {
    const cfg = await getGuild(newGuild.id);
    if (!logEventOn(cfg, 'serverChanges')) return;
    const ch = newGuild.channels.cache.get(cfg.logs.channelId);
    if (!ch) return;

    const changes = [];

    // Name
    if (oldGuild.name !== newGuild.name) {
      changes.push({ name: tr('📝 Server Name'), value: `\`${oldGuild.name}\` → \`${newGuild.name}\``, inline: false });
    }

    // Icon
    const oldIcon = oldGuild.iconURL({ size: 256 });
    const newIcon = newGuild.iconURL({ size: 256 });
    if (oldIcon !== newIcon) {
      changes.push({
        name: tr('🖼️ Server Icon'),
        value: `${oldIcon ? `[Old icon](${oldIcon})` : '*None*'} → ${newIcon ? `[New icon](${newIcon})` : '*Removed*'}`,
        inline: false,
      });
    }

    // Banner
    const oldBanner = oldGuild.bannerURL({ size: 1024 });
    const newBanner = newGuild.bannerURL({ size: 1024 });
    if (oldBanner !== newBanner) {
      changes.push({
        name: tr('🎨 Server Banner'),
        value: `${oldBanner ? `[Old banner](${oldBanner})` : '*None*'} → ${newBanner ? `[New banner](${newBanner})` : '*Removed*'}`,
        inline: false,
      });
    }

    // Description
    if (oldGuild.description !== newGuild.description) {
      changes.push({
        name: tr('📄 Description'),
        value: tr('**Before:** {0}\n**After:** {1}', oldGuild.description || tr('*None*'), newGuild.description || tr('*None*')),
        inline: false,
      });
    }

    // Verification level
    const verifyLabels = [tr('None'), tr('Low'), tr('Medium'), tr('High'), tr('Very High')];
    if (oldGuild.verificationLevel !== newGuild.verificationLevel) {
      changes.push({
        name: tr('🔒 Verification Level'),
        value: `${verifyLabels[oldGuild.verificationLevel] ?? oldGuild.verificationLevel} → ${verifyLabels[newGuild.verificationLevel] ?? newGuild.verificationLevel}`,
        inline: true,
      });
    }

    // Boost level
    if (oldGuild.premiumTier !== newGuild.premiumTier) {
      changes.push({
        name: tr('🚀 Boost Tier'),
        value: tr('Tier {0} → Tier {1}', oldGuild.premiumTier, newGuild.premiumTier),
        inline: true,
      });
    }

    // Vanity URL
    if (oldGuild.vanityURLCode !== newGuild.vanityURLCode) {
      changes.push({
        name: tr('🔗 Vanity URL'),
        value: `\`${oldGuild.vanityURLCode || 'none'}\` → \`${newGuild.vanityURLCode || 'none'}\``,
        inline: true,
      });
    }

    if (changes.length === 0) return;

    await ch.send({ embeds: [makeEmbed({
      color: Colors.info,
      title: tr('⚙️ Server Updated'),
      thumbnail: newGuild.iconURL({ size: 256 }),
      fields: changes,
      image: newGuild.bannerURL({ size: 1024 }) ?? undefined,
    })] }).catch(() => {});
  },
};

export default [
  messageDelete, messageBulkDelete, messageUpdate,
  memberLeave, memberUpdate,
  guildBanAdd, guildBanRemove,
  inviteCreate, inviteDelete,
  channelCreate, channelDelete,
  roleCreate, roleDelete,
  webhookUpdate,
  voiceStateUpdate,
  userUpdate,
  guildUpdate,
];
