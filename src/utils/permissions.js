// src/utils/permissions.js
// ─────────────────────────────────────────────────────────────────────────────
// Central access control. Every command goes through `checkCommandAccess`
// (called from events/interactionCreate.js) before it runs.
//
//   OWNER   : the bot owner (OWNER_ID, default 738156905603530844) — can do
//             everything, everywhere, whatever Discord permissions he has.
//   STAFF   : Administrator / Manage Server, or a role added with /config admin-role.
//   SAFE    : per-server flag toggled by the owner with /server-safe. While it is
//             ON, the staff of that server may use /listen and /youtube.
//   PUBLIC  : everybody.
// ─────────────────────────────────────────────────────────────────────────────

import { getGuild } from '../models/index.js';

export const DEFAULT_OWNER_ID = '738156905603530844';
export const OWNER_ID = (process.env.OWNER_ID || DEFAULT_OWNER_ID).trim();

export const isOwner = (userId) => String(userId) === OWNER_ID;

/** Commands only the owner can run — nobody else, ever. */
export const OWNER_ONLY = new Set(['files', 'server-safe', 'upload', 'asus']);

/** Commands that use the VM's bandwidth/disk: owner, or staff when /server-safe is ON. */
export const SAFE_GATED = new Set(['youtube', 'listen', 'download']);

/**
 * Minimum Discord permission (or configured staff role) for every other command.
 * `null` = public. This replaces setDefaultMemberPermissions, which would hide
 * the commands from the owner on servers where he has no Discord permission.
 */
export const COMMAND_PERMS = {
  config: 'ManageGuild', welcome: 'ManageGuild', automod: 'ManageGuild', giveaway: 'ManageGuild',
  levels: 'ManageGuild', adminxp: 'ManageGuild', ticket: 'ManageGuild', antiraid: 'Administrator',
  clear: 'ManageMessages', say: 'ManageMessages', embed: 'ManageMessages', react: 'ManageMessages',
  slowmode: 'ManageChannels', rr: 'ManageRoles', temprole: 'ManageRoles', stickyroles: 'ManageRoles',
  ban: 'BanMembers', unban: 'BanMembers', kick: 'KickMembers',
  mute: 'ModerateMembers', unmute: 'ModerateMembers', warn: 'ModerateMembers',
  infractions: 'ModerateMembers', sanctions: 'ModerateMembers',
  setup: 'ManageGuild', role: 'ManageRoles', clone: 'ManageChannels', lock: 'ManageChannels', unlock: 'ManageChannels',
  nick: 'ManageNicknames', backup: 'Administrator', leave: 'Administrator',
  softban: 'BanMembers', massrole: 'ManageRoles', announce: 'ManageMessages', pin: 'ManageMessages', channel: 'ManageChannels',
  alertes: 'ManageGuild', verification: 'ManageGuild', autoresponder: 'ManageGuild', antialt: 'ManageGuild', emoji: 'ManageGuildExpressions',
};

/** Staff = Manage Server / Administrator, or one of the server's configured admin roles. */
export async function isStaff(interaction) {
  if (!interaction.inGuild()) return false;
  if (interaction.memberPermissions?.has('ManageGuild') || interaction.memberPermissions?.has('Administrator')) return true;
  const cfg = await getGuild(interaction.guildId);
  return (cfg.adminRoles ?? []).some(r => interaction.member?.roles?.cache?.has(r));
}

/** Has the given Discord permission, or is staff-by-role. Owner always passes. */
export async function hasPerm(interaction, perm = 'ManageGuild') {
  if (isOwner(interaction.user.id)) return true;
  if (!interaction.inGuild()) return false;
  if (interaction.memberPermissions?.has(perm) || interaction.memberPermissions?.has('Administrator')) return true;
  const cfg = await getGuild(interaction.guildId);
  return (cfg.adminRoles ?? []).some(r => interaction.member?.roles?.cache?.has(r));
}

/**
 * @returns {Promise<null | 'owner_only' | 'safe_off' | 'staff_only' | 'guild_only'>}
 *          null = allowed, otherwise the reason (a locale key suffix).
 */
export async function checkCommandAccess(interaction, name = interaction.commandName) {
  if (isOwner(interaction.user.id)) return null;

  if (OWNER_ONLY.has(name)) return 'owner_only';

  if (SAFE_GATED.has(name)) {
    if (!interaction.inGuild()) return 'owner_only';
    const cfg = await getGuild(interaction.guildId);
    if (!cfg.serverSafe) return 'owner_only';
    return (await isStaff(interaction)) ? null : 'staff_only';
  }

  const perm = COMMAND_PERMS[name];
  if (perm) {
    if (!interaction.inGuild()) return 'guild_only';
    return (await hasPerm(interaction, perm)) ? null : 'staff_only';
  }
  return null;
}
