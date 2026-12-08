// /afk, /rep, /birthday — light social features stored in the Profile model
import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { Profile, Guild, getProfile } from '../../models/index.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { hasPerm } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

export const afk = {
  data: new SlashCommandBuilder().setName('afk').setDescription('Set yourself as away (removed when you speak again)').setDMPermission(false)
    .addStringOption(o => o.setName('reason').setDescription('Why are you away?').setMaxLength(100)),
  async execute(interaction) {
    const reason = (interaction.options.getString('reason') ?? tr('AFK')).replace(/@/g, '@​');
    await Profile.findOneAndUpdate({ userId: interaction.user.id, guildId: interaction.guildId }, { $set: { afk: { reason, since: new Date() } }, $setOnInsert: { userId: interaction.user.id, guildId: interaction.guildId } }, { upsert: true });
    return interaction.reply({ embeds: [ok(tr('You are now AFK: {0}', reason))] });
  },
};

const REP_COOLDOWN = 24 * 3600e3;
export const rep = {
  data: new SlashCommandBuilder().setName('rep').setDescription('Reputation points').setDMPermission(false)
    .addSubcommand(s => s.setName('give').setDescription('Give +1 rep to someone (once per 24 h)').addUserOption(o => o.setName('user').setDescription('Member').setRequired(true)))
    .addSubcommand(s => s.setName('view').setDescription('See someone\'s reputation').addUserOption(o => o.setName('user').setDescription('Member (default: you)')))
    .addSubcommand(s => s.setName('top').setDescription('Reputation leaderboard')),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), gid = interaction.guildId;
    if (sub === 'give') {
      const u = interaction.options.getUser('user');
      if (u.bot || u.id === interaction.user.id) return interaction.reply({ embeds: [err(tr('You can only give rep to other humans.'))], ephemeral: true });
      await getProfile(interaction.user.id, gid);
      const cutoff = new Date(Date.now() - REP_COOLDOWN);
      const claimed = await Profile.findOneAndUpdate({ userId: interaction.user.id, guildId: gid, $or: [{ lastRepAt: null }, { lastRepAt: { $lt: cutoff } }] }, { $set: { lastRepAt: new Date() } }, { new: true });
      if (!claimed) {
        const p = await getProfile(interaction.user.id, gid);
        return interaction.reply({ embeds: [err(tr('You already gave rep today. Try again <t:{0}:R>.', Math.floor((+p.lastRepAt + REP_COOLDOWN) / 1000)))], ephemeral: true });
      }
      const t = await Profile.findOneAndUpdate({ userId: u.id, guildId: gid }, { $inc: { rep: 1 }, $setOnInsert: { userId: u.id, guildId: gid } }, { upsert: true, new: true });
      return interaction.reply({ embeds: [ok(tr('<@{0}> now has **{1}** rep. ⭐', u.id, t.rep))], allowedMentions: { parse: [] } });
    }
    if (sub === 'view') {
      const u = interaction.options.getUser('user') ?? interaction.user;
      const p = await Profile.findOne({ userId: u.id, guildId: gid });
      return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('⭐ **{0}** has **{1}** rep.', u.tag, p?.rep ?? 0) })], ephemeral: true });
    }
    const top = await Profile.find({ guildId: gid, rep: { $gt: 0 } }).sort({ rep: -1 }).limit(10);
    return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('⭐ Reputation leaderboard'),
      description: top.length ? top.map((p, i) => `**${i + 1}.** <@${p.userId}> — ${p.rep}`).join('\n') : tr('Nobody has rep yet.') })], allowedMentions: { parse: [] } });
  },
};

const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
export const birthday = {
  data: new SlashCommandBuilder().setName('birthday').setDescription('Birthdays announced by the bot').setDMPermission(false)
    .addSubcommand(s => s.setName('set').setDescription('Set your birthday')
      .addIntegerOption(o => o.setName('day').setDescription('Day').setRequired(true).setMinValue(1).setMaxValue(31))
      .addIntegerOption(o => o.setName('month').setDescription('Month').setRequired(true).setMinValue(1).setMaxValue(12)))
    .addSubcommand(s => s.setName('remove').setDescription('Remove your birthday'))
    .addSubcommand(s => s.setName('list').setDescription('Upcoming birthdays on this server'))
    .addSubcommand(s => s.setName('channel').setDescription('Set the announcement channel (staff)').addChannelOption(o => o.setName('channel').setDescription('Channel (leave empty to disable)').addChannelTypes(ChannelType.GuildText))),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), gid = interaction.guildId, uid = interaction.user.id;
    if (sub === 'set') {
      const day = interaction.options.getInteger('day'), month = interaction.options.getInteger('month');
      if (day > DAYS[month - 1]) return interaction.reply({ embeds: [err(tr('That date does not exist.'))], ephemeral: true });
      await Profile.findOneAndUpdate({ userId: uid, guildId: gid }, { $set: { birthday: { day, month } }, $setOnInsert: { userId: uid, guildId: gid } }, { upsert: true });
      return interaction.reply({ embeds: [ok(tr('Birthday saved: {0}/{1}.', day, month))], ephemeral: true });
    }
    if (sub === 'remove') {
      await Profile.updateOne({ userId: uid, guildId: gid }, { $unset: { birthday: '' } });
      return interaction.reply({ embeds: [ok(tr('Birthday removed.'))], ephemeral: true });
    }
    if (sub === 'channel') {
      if (!(await hasPerm(interaction, 'ManageGuild'))) return interaction.reply({ embeds: [err(tr('This needs the Manage Server permission.'))], ephemeral: true });
      const ch = interaction.options.getChannel('channel');
      await Guild.updateOne({ guildId: gid }, { $set: { birthdayChannelId: ch?.id ?? null } }, { upsert: true });
      return interaction.reply({ embeds: [ok(ch ? tr('Birthdays will be announced in <#{0}>.', ch.id) : tr('Birthday announcements disabled.'))], ephemeral: true });
    }
    const all = await Profile.find({ guildId: gid, 'birthday.day': { $exists: true } });
    const now = new Date(), y = now.getUTCFullYear();
    const next = all.map(p => { let d = new Date(Date.UTC(y, p.birthday.month - 1, p.birthday.day)); if (d < new Date(Date.UTC(y, now.getUTCMonth(), now.getUTCDate()))) d = new Date(Date.UTC(y + 1, p.birthday.month - 1, p.birthday.day)); return { p, d }; })
      .sort((a, b) => a.d - b.d).slice(0, 10);
    return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🎂 Upcoming birthdays'),
      description: next.length ? next.map(({ p }) => `<@${p.userId}> — ${p.birthday.day}/${p.birthday.month}`).join('\n') : tr('No birthdays registered yet.') })], ephemeral: true, allowedMentions: { parse: [] } });
  },
};
