// src/events/messageCreate.js
import { getGuild, Profile } from '../models/index.js';
import { runAutomod } from '../handlers/automod.js';
import { handleXp } from '../handlers/levels.js';
import { tr } from '../utils/lang.js';

export default {
  name: 'messageCreate',
  async execute(message) {
    if (message.author.bot || !message.guild) return;

    const cfg = await getGuild(message.guild.id);

    // ─── XP & Levels ──────────────────────────────────────────────────────────
    handleXp(message).catch(() => {});

    // ─── AutoMod ─────────────────────────────────────────────────────────────
    if (cfg.automod?.enabled) {
      const blocked = await runAutomod(message, cfg);
      if (blocked) return;
    }

    // ─── AFK: welcome back / tell people who is away ──────────────────────────
    try {
      const mine = await Profile.findOneAndUpdate({ userId: message.author.id, guildId: message.guild.id, 'afk.since': { $ne: null } }, { $unset: { afk: 1 } });
      if (mine?.afk?.since) message.reply({ content: tr('👋 Welcome back {0}, I removed your AFK status.', `<@${message.author.id}>`), allowedMentions: { repliedUser: false, parse: [] } }).then(m => setTimeout(() => m.delete().catch(() => {}), 8000)).catch(() => {});
      const ids = [...message.mentions.users.keys()].slice(0, 5);
      if (ids.length) {
        const away = await Profile.find({ guildId: message.guild.id, userId: { $in: ids }, 'afk.since': { $ne: null } }).lean();
        if (away.length) message.reply({ content: away.map(a => tr('💤 <@{0}> is AFK: {1} (<t:{2}:R>)', a.userId, a.afk.reason ?? '—', Math.floor(new Date(a.afk.since).getTime() / 1000))).join('\n'), allowedMentions: { parse: [] } }).catch(() => {});
      }
    } catch { /* AFK must never break message handling */ }

    // ─── Auto-responders ──────────────────────────────────────────────────────
    if (cfg.autoresponders?.length && message.content) {
      const text = message.content.toLowerCase();
      const hit = cfg.autoresponders.find(a => a.trigger && (a.exact ? text === a.trigger.toLowerCase() : text.includes(a.trigger.toLowerCase())));
      const key = `${message.channelId}:${hit?.trigger}`;
      if (hit && !(globalThis.__arCool ??= new Map()).has(key)) {
        globalThis.__arCool.set(key, 1); setTimeout(() => globalThis.__arCool.delete(key), 5000);
        message.channel.send({ content: hit.response.slice(0, 1900), allowedMentions: { parse: [] } }).catch(() => {});
      }
    }

    // ─── Prefix Commands (only !clear in this bot) ────────────────────────────
    const prefix = cfg.prefix ?? '!';
    if (!message.content.startsWith(prefix)) return;

    const args = message.content.slice(prefix.length).trim().split(/\s+/);
    const name = args.shift().toLowerCase();

    const cmd = message.client.prefixCmds.get(name);
    if (!cmd?.prefixExecute) return;

    try {
      await cmd.prefixExecute(message, args, cfg);
    } catch (e) {
      console.error(`[PREFIX ERROR] ${name}:`, e);
      message.reply(tr('❌ An error occurred.')).catch(() => {});
    }
  },
};
