// src/events/guildMemberAdd.js
import { logEventOn } from '../utils/logEvents.js';
import { DEFAULTS_EN } from '../utils/defaults.js';
import { EmbedBuilder } from 'discord.js';
import { getGuild, getMember } from '../models/index.js';
import { applyVars, makeEmbed, Colors } from '../utils/index.js';
import { t, getLang } from '../locales/index.js';
import { handleAntiRaid } from '../handlers/antiraid.js';
import { tr } from '../utils/lang.js';

export default {
  name: 'guildMemberAdd',
  async execute(member) {
    const cfg  = await getGuild(member.guild.id);
    const lang = getLang(cfg);

    // ── Anti-Raid ─────────────────────────────────────────────────────────────
    if (cfg.antiraid?.enabled) {
      const raided = await handleAntiRaid(member, cfg);
      if (raided) return;
    }

    // ── Anti-alt: reject brand-new accounts ───────────────────────────────────
    if (cfg.antialt?.enabled && !member.user.bot) {
      const ageDays = (Date.now() - member.user.createdTimestamp) / 86_400_000;
      if (ageDays < (cfg.antialt.minDays ?? 7)) {
        await member.send(tr('Your account is too new to join **{0}** (minimum {1} days). Come back later!', member.guild.name, cfg.antialt.minDays)).catch(() => {});
        if (cfg.antialt.action === 'ban') await member.ban({ reason: tr('[Cheezivo] Anti-alt: account too new') }).catch(() => {});
        else await member.kick(tr('[Cheezivo] Anti-alt: account too new')).catch(() => {});
        return;
      }
    }

    // ── Sticky Roles ──────────────────────────────────────────────────────────
    const memberData = await getMember(member.id, member.guild.id);
    if (memberData.stickyRoles?.length > 0) {
      for (const roleId of memberData.stickyRoles) {
        const role = member.guild.roles.cache.get(roleId);
        if (role && member.manageable) await member.roles.add(role).catch(() => {});
      }
    }

    // ── Auto-Roles ────────────────────────────────────────────────────────────
    const autoroles = cfg.welcome?.autoroles ?? [];
    const delay     = cfg.welcome?.autoroleDelay ?? 0;
    const assign = async () => {
      for (const roleId of autoroles) {
        const role = member.guild.roles.cache.get(roleId);
        if (role && member.manageable) await member.roles.add(role).catch(() => {});
      }
    };
    if (autoroles.length > 0) {
      if (delay > 0) setTimeout(assign, delay * 1000);
      else await assign();
    }

    // ── Logs ──────────────────────────────────────────────────────────────────
    if (logEventOn(cfg, 'memberJoin')) {
      const ch = member.guild.channels.cache.get(cfg.logs.channelId);
      if (ch) await ch.send({ embeds: [makeEmbed({
        color: Colors.success,
        author: { name: t('log_member_joined', lang, { tag: member.user.tag }), iconURL: member.user.displayAvatarURL() },
        fields: [
          { name: tr('User'),            value: `<@${member.id}>`, inline: true },
          { name: tr('Account created'), value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, inline: true },
          { name: tr('Member #'),        value: String(member.guild.memberCount), inline: true },
        ],
      })] }).catch(() => {});
    }

    // ── Welcome Message ───────────────────────────────────────────────────────
    const w = cfg.welcome;
    if (!w?.enabled || !w.channelId) return;
    const ch = member.guild.channels.cache.get(w.channelId);
    if (!ch) return;

    const vars = {
      user:        `<@${member.id}>`,
      username:    member.user.username,
      tag:         member.user.tag,
      server:      member.guild.name,
      memberCount: member.guild.memberCount,
    };

    const rawMsg = (!w.message || w.message === DEFAULTS_EN.welcome) ? t('welcome_default_message', lang, vars) : w.message;
    const text   = applyVars(rawMsg, vars);

    if (w.embedEnabled ?? true) {
      const e = new EmbedBuilder()
        .setColor(w.embedColor ?? '#F5C542')
        .setTitle(applyVars(t('welcome_title', lang, vars), vars))
        .setDescription(text)
        .setThumbnail(member.user.displayAvatarURL({ size: 256 }))
        .setFooter({ text: applyVars(t('welcome_footer', lang, vars), vars) })
        .setTimestamp();
      if (w.embedImage) e.setImage(w.embedImage);
      await ch.send({ embeds: [e] }).catch(() => {});
    } else {
      await ch.send(text).catch(() => {});
    }

    if (w.dmMessage) await member.send(applyVars(w.dmMessage, vars)).catch(() => {});
  },
};
