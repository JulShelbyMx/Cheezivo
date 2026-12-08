// src/handlers/levels.js — award XP on each message, announce level ups
import { EmbedBuilder } from 'discord.js';
import { getMember, getGuild, Member } from '../models/index.js';
import { randomXp, levelFromXp, xpInCurrentLevel, xpNeededForNext, progressBar, XP_COOLDOWN_MS } from '../utils/levels.js';
import { Colors } from '../utils/index.js';
import { t, getLang } from '../locales/index.js';
import { tr } from '../utils/lang.js';

export async function handleXp(message) {
  if (!message.guild || message.author.bot) return;
  if (!message.content && message.attachments.size === 0) return;

  const cfg = await getGuild(message.guild.id);
  if (!cfg.levels?.enabled) return;

  // Check ignored channels / roles
  if (cfg.levels.ignoredChannels?.includes(message.channel.id)) return;
  if (cfg.levels.ignoredRoles?.some(r => message.member?.roles.cache.has(r))) return;

  const memberData = await getMember(message.author.id, message.guild.id);

  // Cooldown — only 1 XP award per 60 seconds
  const now = Date.now();
  if (memberData.lastXpAt && (now - memberData.lastXpAt.getTime()) < XP_COOLDOWN_MS) return;

  const multiplier = cfg.levels.multiplier ?? 1;
  const earned     = Math.round(randomXp(message.content?.length ?? 0) * multiplier);
  const oldLevel   = memberData.level ?? 0;
  const newXp      = (memberData.xp ?? 0) + earned;
  const newLevel   = levelFromXp(newXp);

  await Member.updateOne(
    { userId: message.author.id, guildId: message.guild.id },
    { $set: { xp: newXp, level: newLevel, lastXpAt: new Date() } }
  );

  // Level up!
  if (newLevel > oldLevel) {
    await announceLevel(message, newLevel, newXp, cfg);
  }
}

async function announceLevel(message, newLevel, totalXp, cfg) {
  const current  = xpInCurrentLevel(totalXp);
  const needed   = xpNeededForNext(totalXp);
  const bar      = progressBar(current, needed, 14);

  const embed = new EmbedBuilder()
    .setColor(Colors.brand)
    .setAuthor({
      name: tr('{0} levelled up! 🎉', message.author.username),
      iconURL: message.author.displayAvatarURL(),
    })
    .setDescription(t('level_up', getLang(cfg), { level: newLevel }))
    .addFields(
      { name: tr('📊 Progress'), value: `\`${bar}\` ${current}/${needed} XP`, inline: false },
      { name: tr('⭐ Total XP'), value: `${totalXp.toLocaleString()}`, inline: true },
      { name: tr('🏆 Level'),    value: `${newLevel}`, inline: true },
    )
    .setTimestamp();

  // Send in configured channel or fallback to message channel
  let targetChannel = message.channel;
  if (cfg.levels.channelId) {
    const ch = message.guild.channels.cache.get(cfg.levels.channelId);
    if (ch) targetChannel = ch;
  }

  await targetChannel.send({ content: `<@${message.author.id}>`, embeds: [embed] }).catch(() => {});
}
