// src/handlers/reactionRoles.js
import { ReactionRole, getGuild } from '../models/index.js';
import { makeEmbed, Colors } from '../utils/index.js';
import { t, getLang } from '../locales/index.js';
import { tr } from '../utils/lang.js';

// ── Handle button/dropdown interactions ───────────────────────────────────────
export async function handleRRInteraction(interaction) {
  const id = interaction.customId;
  let messageId, selectedRoles;

  if (interaction.isButton() && id.startsWith('rr_btn_')) {
    const after  = id.slice('rr_btn_'.length);
    const sepIdx = after.indexOf('_');
    messageId    = after.slice(0, sepIdx);
    selectedRoles = [after.slice(sepIdx + 1)];
  } else if (interaction.isStringSelectMenu() && id.startsWith('rr_sel_')) {
    messageId     = id.slice('rr_sel_'.length);
    selectedRoles = interaction.values;
  } else {
    return;
  }

  const cfg = await ReactionRole.findOne({ guildId: interaction.guild.id, messageId });
  const gcfg = await getGuild(interaction.guild.id);
  const lang = getLang(gcfg);
  if (!cfg) return interaction.reply({ embeds: [makeEmbed({ color: Colors.error, description: tr('❌  Reaction role config not found.') })], ephemeral: true });

  await applyRoles(interaction.member, interaction.guild, cfg, selectedRoles, interaction);
}

// ── Handle emoji reactions ────────────────────────────────────────────────────
export async function handleRRReaction(reaction, user, adding) {
  if (user.bot) return;
  if (reaction.partial) await reaction.fetch().catch(() => {});

  const guild = reaction.message.guild;
  if (!guild) return;

  const cfg = await ReactionRole.findOne({ guildId: guild.id, messageId: reaction.message.id });
  if (!cfg) return;

  const iface = cfg.interface ?? (cfg.useSelect ? 'dropdown' : 'buttons');
  if (iface !== 'reactions') return;

  // Match emoji — support both unicode and custom
  const emojiId = reaction.emoji.id;
  const emojiName = reaction.emoji.name;
  const opt = cfg.options.find(o => {
    if (!o.emoji) return false;
    // Custom emoji: <:name:id> or <a:name:id>
    const customMatch = o.emoji.match(/<a?:\w+:(\d+)>/);
    if (customMatch) return emojiId === customMatch[1];
    // Unicode emoji
    return o.emoji === emojiName || o.emoji === reaction.emoji.toString();
  });

  if (!opt) return;

  const member = await guild.members.fetch(user.id).catch(() => null);
  if (!member) return;

  // Check restrictions
  if (cfg.requiredRoles?.length > 0 && !cfg.requiredRoles.some(r => member.roles.cache.has(r))) {
    await user.send(tr('❌ You don\'t have the required role to use this reaction role.')).catch(() => {});
    // Remove their reaction
    await reaction.users.remove(user.id).catch(() => {});
    return;
  }
  if (cfg.blacklistRoles?.length > 0 && cfg.blacklistRoles.some(r => member.roles.cache.has(r))) {
    await reaction.users.remove(user.id).catch(() => {});
    return;
  }

  const role = guild.roles.cache.get(opt.roleId);
  if (!role) return;

  if (adding) {
    // Adding reaction = add role
    if (cfg.mode === 'unique') {
      // Remove other roles from this RR first
      for (const o of cfg.options) {
        if (o.roleId !== opt.roleId && member.roles.cache.has(o.roleId)) {
          await member.roles.remove(o.roleId).catch(() => {});
          // Also remove their other reactions
          const otherOpt = cfg.options.find(x => x.roleId === o.roleId);
          if (otherOpt?.emoji) {
            const otherReaction = reaction.message.reactions.cache.find(r => {
              const customMatch = otherOpt.emoji.match(/<a?:\w+:(\d+)>/);
              return customMatch ? r.emoji.id === customMatch[1] : r.emoji.name === otherOpt.emoji;
            });
            await otherReaction?.users.remove(user.id).catch(() => {});
          }
        }
      }
    }
    await member.roles.add(role).catch(() => {});
    if (cfg.mode === 'temp' && cfg.tempDuration) {
      setTimeout(() => member.roles.remove(role).catch(() => {}), cfg.tempDuration * 60 * 1000);
    }
  } else {
    // Removing reaction = remove role (only for toggle/multiple)
    if (cfg.mode === 'toggle' || cfg.mode === 'multiple') {
      await member.roles.remove(role).catch(() => {});
    }
  }
}

// ── Core role apply logic (for button/dropdown) ───────────────────────────────
/** Tente d'ajouter / retirer un rôle et dit VRAIMENT si ça a marché (avant : l'erreur était avalée et le bot annonçait « ajouté » à tort). */
async function changeRole(member, role, add, me, reason) {
  if (role.managed) return 'managed';                                               // rôle géré par une intégration / un bot
  if (!me?.permissions.has('ManageRoles')) return 'perm';                           // le bot n'a pas « Gérer les rôles »
  if (role.position >= me.roles.highest.position) return 'hierarchy';               // le rôle est AU-DESSUS (ou égal) du rôle du bot
  try { await (add ? member.roles.add(role, reason) : member.roles.remove(role, reason)); }
  catch (e) { console.error(`[RR] ${add ? 'ajout' : 'retrait'} du rôle ${role.id} impossible :`, e.code ?? '', e.message); return e.code === 50013 ? 'hierarchy' : 'other'; }
  // Vérification finale : on relit le membre pour être sûr que le rôle est bien (ou n'est plus) là
  const fresh = await member.guild.members.fetch({ user: member.id, force: true }).catch(() => null);
  if (fresh && fresh.roles.cache.has(role.id) !== add) return 'other';
  return null;
}

async function applyRoles(member, guild, cfg, selectedRoles, interaction) {
  // Check restrictions
  if (cfg.requiredRoles?.length > 0 && !cfg.requiredRoles.some(r => member.roles.cache.has(r))) {
    return interaction.reply({ embeds: [makeEmbed({ color: Colors.error, description: tr('❌  You don\'t have the required role to use this.') })], ephemeral: true });
  }
  if (cfg.blacklistRoles?.length > 0 && cfg.blacklistRoles.some(r => member.roles.cache.has(r))) {
    return interaction.reply({ embeds: [makeEmbed({ color: Colors.error, description: tr('❌  You are not allowed to use this.') })], ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });
  const me = guild.members.me ?? await guild.members.fetchMe().catch(() => null);
  const why = 'Reaction role';
  const added = [], removed = [], failed = [];
  const add = async (role) => { const f = await changeRole(member, role, true, me, why); f ? failed.push([role.id, f]) : added.push(role.id); return !f; };
  const del = async (role) => { const f = await changeRole(member, role, false, me, why); f ? failed.push([role.id, f]) : removed.push(role.id); return !f; };

  for (const roleId of selectedRoles) {
    const opt  = cfg.options.find(o => o.roleId === roleId);
    if (!opt) continue;
    const role = guild.roles.cache.get(roleId) ?? await guild.roles.fetch(roleId).catch(() => null);
    if (!role) { failed.push([roleId, 'missing']); continue; }
    const has  = member.roles.cache.has(roleId);

    switch (cfg.mode) {
      case 'unique': {
        if (has) break;                                                   // déjà ce rôle : rien à changer
        const ok = await add(role);
        if (ok) for (const o of cfg.options) {                            // on ne retire les autres qu'APRÈS avoir réussi à donner le nouveau
          if (o.roleId !== roleId && member.roles.cache.has(o.roleId)) { const r = guild.roles.cache.get(o.roleId); if (r) await del(r); }
        }
        break;
      }
      case 'toggle':
      case 'multiple': { await (has ? del(role) : add(role)); break; }
      case 'temp': {
        if (await add(role) && cfg.tempDuration) setTimeout(() => member.roles.remove(role).catch(() => {}), cfg.tempDuration * 60 * 1000);
        break;
      }
    }
  }

  const reasons = {
    hierarchy: tr('the role is above the bot\'s role: move the bot\'s role higher in Server Settings → Roles'),
    perm: tr('the bot lacks the "Manage Roles" permission'),
    managed: tr('this role is managed by an integration and cannot be given'),
    missing: tr('this role no longer exists'),
    other: tr('Discord refused the change'),
  };
  const lines = [];
  if (added.length)   lines.push(tr('✅ Added: {0}', added.map(r => `<@&${r}>`).join(', ')));
  if (removed.length) lines.push(tr('➖ Removed: {0}', removed.map(r => `<@&${r}>`).join(', ')));
  for (const [id, r] of failed) lines.push(`❌ <@&${id}> — ${reasons[r] ?? reasons.other}`);
  const desc = lines.length > 0 ? lines.join('\n') : tr('No changes.');

  await interaction.editReply({ embeds: [makeEmbed({ color: failed.length ? Colors.error : Colors.success, description: desc, timestamp: false })] });
}
