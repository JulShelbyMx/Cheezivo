// src/handlers/backup.js — snapshot a server's structure (roles + channels) and restore it.
// Messages, members, bans and emojis are NOT included (same scope as most backup bots).
import { ChannelType, PermissionsBitField } from 'discord.js';

export const MAX_BACKUPS_PER_GUILD = 10;
export const jobs = new Map(); // guildId → { kind, backupId, total, done, step, cancelled, startedAt }

const RESTORABLE = new Set([ChannelType.GuildText, ChannelType.GuildVoice, ChannelType.GuildCategory, ChannelType.GuildAnnouncement, ChannelType.GuildStageVoice, ChannelType.GuildForum]);

export async function snapshot(guild) {
  await guild.roles.fetch();
  const channels = await guild.channels.fetch();
  const roleOverwrites = (c) => [...c.permissionOverwrites.cache.values()].filter(o => o.type === 0)
    .map(o => ({ roleId: o.id, allow: o.allow.bitfield.toString(), deny: o.deny.bitfield.toString() }));
  return {
    v: 1,
    guild: { name: guild.name, verificationLevel: guild.verificationLevel, defaultMessageNotifications: guild.defaultMessageNotifications,
      explicitContentFilter: guild.explicitContentFilter, afkTimeout: guild.afkTimeout },
    roles: [...guild.roles.cache.values()].filter(r => !r.managed).map(r => ({
      id: r.id, name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable, permissions: r.permissions.bitfield.toString(),
      position: r.position, everyone: r.id === guild.id })),
    channels: [...channels.values()].filter(c => c && RESTORABLE.has(c.type)).map(c => ({
      id: c.id, type: c.type, name: c.name, parentId: c.parentId ?? null, position: c.rawPosition,
      topic: c.topic ?? null, nsfw: !!c.nsfw, rateLimitPerUser: c.rateLimitPerUser ?? 0, bitrate: c.bitrate ?? null, userLimit: c.userLimit ?? null,
      overwrites: roleOverwrites(c) })),
  };
}

export const counts = (data) => ({
  roles: data.roles.filter(r => !r.everyone).length,
  categories: data.channels.filter(c => c.type === ChannelType.GuildCategory).length,
  channels: data.channels.filter(c => c.type !== ChannelType.GuildCategory).length,
});

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** Restore into `guild`. opts: { roles, channels, clean, onProgress }. Honors job.cancelled. */
export async function restore(guild, data, opts, job) {
  const log = { createdRoles: 0, createdChannels: 0, skipped: 0, failed: 0, cancelled: false };
  const tick = async (step) => { job.step = step; job.done++; await opts.onProgress?.(); await sleep(250); return job.cancelled; };
  const me = guild.members.me ?? await guild.members.fetchMe();
  const roleMap = new Map(); // old id → new id

  const wantRoles = opts.roles ? data.roles.filter(r => !r.everyone).length : 0;
  const wantChans = opts.channels ? data.channels.length : 0;
  job.total = wantRoles + wantChans + (opts.clean ? 1 : 0) + 1;

  // 0. Optional wipe (never touches managed roles, roles above the bot, or the channel the command was run in)
  if (opts.clean) {
    if (opts.channels) for (const c of (await guild.channels.fetch()).values()) {
      if (c && c.id !== opts.keepChannelId && c.deletable) await c.delete('[Cheezivo] backup restore (clean)').catch(() => {});
    }
    if (opts.roles) for (const r of guild.roles.cache.values()) {
      if (r.id !== guild.id && !r.managed && r.position < me.roles.highest.position) await r.delete('[Cheezivo] backup restore (clean)').catch(() => {});
    }
    if (await tick('clean')) { log.cancelled = true; return log; }
  }

  // 1. Roles — highest first so the final order matches the original
  const existing = new Map([...guild.roles.cache.values()].map(r => [r.name, r]));
  for (const r of data.roles) if (r.everyone) roleMap.set(r.id, guild.id);
  if (opts.roles) {
    const ev = data.roles.find(r => r.everyone);
    if (ev) await guild.roles.everyone.setPermissions(new PermissionsBitField(BigInt(ev.permissions))).catch(() => {});
    for (const r of data.roles.filter(r => !r.everyone).sort((a, b) => b.position - a.position)) {
      if (job.cancelled) { log.cancelled = true; return log; }
      const same = existing.get(r.name);
      if (same && !opts.clean) { roleMap.set(r.id, same.id); log.skipped++; if (await tick(r.name)) { log.cancelled = true; return log; } continue; }
      try {
        const nr = await guild.roles.create({ name: r.name, color: r.color, hoist: r.hoist, mentionable: r.mentionable,
          permissions: new PermissionsBitField(BigInt(r.permissions)), reason: '[Cheezivo] backup restore' });
        roleMap.set(r.id, nr.id); log.createdRoles++;
      } catch { log.failed++; }
      if (await tick(r.name)) { log.cancelled = true; return log; }
    }
  } else {
    // Not restoring roles: map by name to the roles that already exist
    for (const r of data.roles) { const same = existing.get(r.name); if (same) roleMap.set(r.id, same.id); }
  }

  // 2. Channels — categories first
  if (opts.channels) {
    const chanMap = new Map();
    const have = new Map([...guild.channels.cache.values()].map(c => [`${c.type}:${c.name}:${c.parentId ?? ''}`, c]));
    const ordered = [...data.channels.filter(c => c.type === ChannelType.GuildCategory), ...data.channels.filter(c => c.type !== ChannelType.GuildCategory)]
      .sort((a, b) => (a.type === ChannelType.GuildCategory ? 0 : 1) - (b.type === ChannelType.GuildCategory ? 0 : 1) || a.position - b.position);
    for (const c of ordered) {
      if (job.cancelled) { log.cancelled = true; return log; }
      const parentId = c.parentId ? chanMap.get(c.parentId) ?? null : null;
      const dup = have.get(`${c.type}:${c.name}:${parentId ?? ''}`);
      if (dup && !opts.clean) { chanMap.set(c.id, dup.id); log.skipped++; if (await tick(c.name)) { log.cancelled = true; return log; } continue; }
      try {
        const overwrites = c.overwrites.filter(o => roleMap.has(o.roleId)).map(o => ({
          id: roleMap.get(o.roleId), allow: new PermissionsBitField(BigInt(o.allow)), deny: new PermissionsBitField(BigInt(o.deny)) }));
        const nc = await guild.channels.create({
          name: c.name, type: c.type, parent: parentId ?? undefined, topic: c.topic ?? undefined, nsfw: c.nsfw,
          rateLimitPerUser: c.rateLimitPerUser || undefined, bitrate: c.type === ChannelType.GuildVoice ? (c.bitrate ?? undefined) : undefined,
          userLimit: c.userLimit || undefined, permissionOverwrites: overwrites, reason: '[Cheezivo] backup restore' });
        chanMap.set(c.id, nc.id); log.createdChannels++;
      } catch { log.failed++; }
      if (await tick(c.name)) { log.cancelled = true; return log; }
    }
  }

  // 3. Basic server settings
  try {
    await guild.edit({ verificationLevel: data.guild.verificationLevel, defaultMessageNotifications: data.guild.defaultMessageNotifications,
      explicitContentFilter: data.guild.explicitContentFilter, afkTimeout: data.guild.afkTimeout, reason: '[Cheezivo] backup restore' });
  } catch { /* optional */ }
  await tick('done');
  return log;
}
