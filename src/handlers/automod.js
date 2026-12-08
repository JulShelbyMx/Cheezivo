// src/handlers/automod.js
import { isSpamming, uid, makeEmbed, Colors } from '../utils/index.js';
import { t, getLang } from '../locales/index.js';
import { getMember } from '../models/index.js';
import { tr } from '../utils/lang.js';

export async function runAutomod(message, cfg) {
  const am = cfg.automod;
  if (!am?.enabled) return false;

  if (message.author.bot) return false;
  if (message.member?.permissions.has('ManageMessages')) return false;

  if (am.immuneRoles?.some(r => message.member?.roles.cache.has(r))) return false;
  if (am.immuneChannels?.includes(message.channel.id)) return false;

  let violation = null;

  if (!violation && am.antiSpam?.enabled) {
    if (isSpamming(message.author.id, message.guild.id, am.antiSpam)) {
      violation = { rule: tr('Anti-Spam'), label: tr('spam detected') };
    }
  }

  if (!violation && am.badWords?.enabled && am.badWords.words?.length > 0) {
    const lower = message.content.toLowerCase();
    const found = am.badWords.words.find(w => lower.includes(w.toLowerCase()));
    if (found) violation = { rule: tr('Bad Words'), label: tr('forbidden word: `{0}`', found) };
  }

  if (!violation && am.antiLinks?.enabled) {
    const urlPattern = /https?:\/\/\S+/gi;
    const urls = message.content.match(urlPattern) || [];
    const whitelist = am.antiLinks.whitelist || [];
    const blocked = urls.some(url => !whitelist.some(w => url.includes(w)));
    if (blocked) violation = { rule: tr('Anti-Links'), label: tr('unauthorised link') };
  }

  if (!violation && am.antiInvites?.enabled) {
    if (/discord\.gg\/\S+/i.test(message.content)) {
      violation = { rule: tr('Anti-Invites'), label: tr('Discord invite link') };
    }
  }

  if (!violation && am.antiCaps?.enabled && message.content.length > 10) {
    const letters = message.content.replace(/[^a-zA-Z]/g, '');
    if (letters.length > 5) {
      const capsPct = (message.content.replace(/[^A-Z]/g, '').length / letters.length) * 100;
      if (capsPct >= (am.antiCaps.threshold ?? 70)) {
        violation = { rule: tr('Anti-Caps'), label: tr('{0}% caps', Math.round(capsPct)) };
      }
    }
  }

  if (!violation) return false;

  await message.delete().catch(() => {});

  const warnMsg = await message.channel.send({
    embeds: [makeEmbed({
      color: Colors.warn,
      description: `${message.author.toString()} — **${violation.rule}**: ${violation.label}`,
      timestamp: false,
    })],
  }).catch(() => null);
  if (warnMsg) setTimeout(() => warnMsg.delete().catch(() => {}), 6000);

  const punishment = am.punishment ?? 'warn';
  const reason = tr('[AutoMod] {0}: {1}', violation.rule, violation.label);

  if (punishment === 'warn') {
    const data = await getMember(message.author.id, message.guild.id);
    data.warns.push({ id: uid(), reason, moderatorId: message.client.user.id });
    await data.save();
  }
  if (punishment === 'mute') {
    const dur = (am.muteDuration ?? 10) * 60 * 1000;
    await message.member.timeout(dur, reason).catch(() => {});
  }
  if (punishment === 'kick') await message.member.kick(reason).catch(() => {});
  if (punishment === 'ban')  await message.guild.bans.create(message.author.id, { reason }).catch(() => {});

  if (am.logChannelId) {
    const ch = message.guild.channels.cache.get(am.logChannelId);
    if (ch) {
      await ch.send({
        embeds: [makeEmbed({
          color: Colors.warn,
          title: t('automod_log_title', getLang(cfg)),
          fields: [
            { name: tr('User'),    value: `<@${message.author.id}> (${message.author.tag})`, inline: true },
            { name: tr('Rule'),    value: violation.rule,  inline: true },
            { name: tr('Action'),  value: punishment,      inline: true },
            { name: tr('Channel'), value: `<#${message.channel.id}>`, inline: true },
            { name: tr('Content'), value: message.content?.slice(0, 500) || '*empty*' },
          ],
        })],
      }).catch(() => {});
    }
  }

  return true;
}
