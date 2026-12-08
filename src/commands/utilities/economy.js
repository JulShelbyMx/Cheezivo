// /economy — virtual cheese coins (no real value). Atomic updates, cooldowns, caps.
import { SlashCommandBuilder } from 'discord.js';
import { Profile, getProfile } from '../../models/index.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';
import { randomInt } from 'node:crypto';

const H = 3600e3, DAILY_CD = 22 * H, WEEKLY_CD = 6.5 * 24 * H, WORK_CD = 1 * H;
const MAX_BET = 1000, MAX_BAL = 1e12;
const coin = n => `🧀 **${n.toLocaleString('en-US')}**`;
const ready = (f, cutoff) => ({ $or: [{ [f]: null }, { [f]: { $exists: false } }, { [f]: { $lt: cutoff } }] });

async function claim(uid, gid, field, cd, amount, extra = {}) {
  await getProfile(uid, gid);
  return Profile.findOneAndUpdate({ userId: uid, guildId: gid, ...ready(field, new Date(Date.now() - cd)) },
    { $set: { [field]: new Date(), ...extra.$set }, $inc: { balance: amount, ...extra.$inc } }, { new: true });
}
const nextAt = (p, f, cd) => Math.floor((+p[f] + cd) / 1000);

const SLOT = ['🧀', '🍋', '🍒', '🔔', '💎'];
export default {
  data: new SlashCommandBuilder().setName('economy').setDescription('Virtual cheese coins: daily, work, pay, slots…').setDMPermission(false)
    .addSubcommand(s => s.setName('balance').setDescription('See a balance').addUserOption(o => o.setName('user').setDescription('Member (default: you)')))
    .addSubcommand(s => s.setName('daily').setDescription('Claim your daily coins (streak bonus)'))
    .addSubcommand(s => s.setName('weekly').setDescription('Claim your weekly coins'))
    .addSubcommand(s => s.setName('work').setDescription('Work for a few coins (once per hour)'))
    .addSubcommand(s => s.setName('pay').setDescription('Give coins to someone')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addIntegerOption(o => o.setName('amount').setDescription('Amount').setRequired(true).setMinValue(1).setMaxValue(1_000_000)))
    .addSubcommand(s => s.setName('slots').setDescription('Try the cheese slot machine')
      .addIntegerOption(o => o.setName('bet').setDescription(`Bet (1-${MAX_BET})`).setRequired(true).setMinValue(1).setMaxValue(MAX_BET)))
    .addSubcommand(s => s.setName('top').setDescription('Richest members')),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), gid = interaction.guildId, uid = interaction.user.id;
    if (sub === 'balance') {
      const u = interaction.options.getUser('user') ?? interaction.user;
      const p = await Profile.findOne({ userId: u.id, guildId: gid });
      return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('{0} has {1} cheese coins.', `**${u.tag}**`, coin(p?.balance ?? 0))})], ephemeral: true });
    }
    if (sub === 'daily') {
      const before = await getProfile(uid, gid);
      const keep = before.lastDaily && Date.now() - +before.lastDaily < 48 * H;
      const streak = keep ? Math.min(before.dailyStreak + 1, 30) : 1;
      const amount = 100 + (streak - 1) * 10;
      const p = await claim(uid, gid, 'lastDaily', DAILY_CD, amount, { $set: { dailyStreak: streak } });
      if (!p) return interaction.reply({ embeds: [err(tr('Already claimed. Come back <t:{0}:R>.', nextAt(before, 'lastDaily', DAILY_CD)))], ephemeral: true });
      return interaction.reply({ embeds: [ok(tr('You got {0}! Streak: **{1}** day(s). Balance: {2}', coin(amount), streak, coin(p.balance)))] });
    }
    if (sub === 'weekly') {
      const before = await getProfile(uid, gid);
      const p = await claim(uid, gid, 'lastWeekly', WEEKLY_CD, 700);
      if (!p) return interaction.reply({ embeds: [err(tr('Already claimed. Come back <t:{0}:R>.', nextAt(before, 'lastWeekly', WEEKLY_CD)))], ephemeral: true });
      return interaction.reply({ embeds: [ok(tr('You got {0}! Balance: {1}', coin(700), coin(p.balance)))] });
    }
    if (sub === 'work') {
      const before = await getProfile(uid, gid), amount = randomInt(20, 81);
      const p = await claim(uid, gid, 'lastWork', WORK_CD, amount);
      if (!p) return interaction.reply({ embeds: [err(tr('You are tired. Work again <t:{0}:R>.', nextAt(before, 'lastWork', WORK_CD)))], ephemeral: true });
      return interaction.reply({ embeds: [ok(tr('You worked at the cheese factory and earned {0}. Balance: {1}', coin(amount), coin(p.balance)))] });
    }
    if (sub === 'pay') {
      const u = interaction.options.getUser('user'), amount = interaction.options.getInteger('amount');
      if (u.bot || u.id === uid) return interaction.reply({ embeds: [err(tr('You can only pay other humans.'))], ephemeral: true });
      await getProfile(uid, gid);
      const from = await Profile.findOneAndUpdate({ userId: uid, guildId: gid, balance: { $gte: amount } }, { $inc: { balance: -amount } }, { new: true });
      if (!from) return interaction.reply({ embeds: [err(tr('You don\'t have enough coins.'))], ephemeral: true });
      await Profile.findOneAndUpdate({ userId: u.id, guildId: gid }, { $inc: { balance: amount }, $setOnInsert: { userId: u.id, guildId: gid } }, { upsert: true });
      return interaction.reply({ embeds: [ok(tr('You gave {0} to <@{1}>.', coin(amount), u.id))], allowedMentions: { parse: [] } });
    }
    if (sub === 'slots') {
      const bet = interaction.options.getInteger('bet');
      await getProfile(uid, gid);
      const paid = await Profile.findOneAndUpdate({ userId: uid, guildId: gid, balance: { $gte: bet } }, { $inc: { balance: -bet } }, { new: true });
      if (!paid) return interaction.reply({ embeds: [err(tr('You don\'t have enough coins.'))], ephemeral: true });
      const r = [0, 0, 0].map(() => SLOT[randomInt(SLOT.length)]);
      const same = new Set(r).size;
      const mult = same === 1 ? (r[0] === '💎' ? 10 : 5) : same === 2 ? 1.5 : 0;
      const win = Math.floor(bet * mult);
      const end = win ? await Profile.findOneAndUpdate({ userId: uid, guildId: gid }, { $inc: { balance: win } }, { new: true }) : paid;
      return interaction.reply({ embeds: [makeEmbed({ color: win ? Colors.success : Colors.error, title: `🎰 ${r.join(' | ')}`,
        description: (win ? tr('You won {0}!', coin(win)) : tr('You lost {0}.', coin(bet))) + '\n' + tr('Balance: {0}', coin(end.balance)) })] });
    }
    const top = await Profile.find({ guildId: gid, balance: { $gt: 0 } }).sort({ balance: -1 }).limit(10);
    return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🧀 Richest members'),
      description: top.length ? top.map((p, i) => `**${i + 1}.** <@${p.userId}> — ${p.balance.toLocaleString('en-US')}`).join('\n') : tr('Nobody has coins yet.') })], allowedMentions: { parse: [] } });
  },
};
