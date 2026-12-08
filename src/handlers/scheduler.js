// src/handlers/scheduler.js
import { TempAction, Giveaway, getGuild } from '../models/index.js';
import { brand, makeEmbed, Colors } from '../utils/index.js';
import { tr, enterGuildLang } from '../utils/lang.js';

// ─── Temp Bans / Mutes ─────────────────────────────────────────────────────────
export async function checkTempActions(client) {
  try {
    const expired = await TempAction.find({ expiresAt: { $lte: new Date() } });
    for (const action of expired) {
      try {
        const guild = client.guilds.cache.get(action.guildId);
        if (!guild) { await action.deleteOne(); continue; }

        if (action.type === 'ban') {
          await guild.bans.remove(action.userId, 'Temp-ban expired').catch(() => {});
        } else if (action.type === 'mute') {
          const member = await guild.members.fetch(action.userId).catch(() => null);
          if (member) await member.timeout(null, 'Temp-mute expired').catch(() => {});
        }
        await action.deleteOne();
      } catch (e) {
        console.error('[Scheduler] TempAction error:', e.message);
      }
    }
  } catch (e) {
    console.error('[Scheduler] checkTempActions:', e.message);
  }
}

// ─── Giveaways ─────────────────────────────────────────────────────────────────
export async function checkGiveaways(client) {
  try {
    const ended = await Giveaway.find({ endsAt: { $lte: new Date() }, ended: false });
    for (const gw of ended) {
      await finalizeGiveaway(client, gw);
    }
  } catch (e) {
    console.error('[Scheduler] checkGiveaways:', e.message);
  }
}

export async function finalizeGiveaway(client, gw) {
  try {
    gw.ended = true;
    await enterGuildLang(gw.guildId);
    const channel = client.channels.cache.get(gw.channelId);
    const message = channel ? await channel.messages.fetch(gw.messageId).catch(() => null) : null;

    // Pick winners (with bonus entries support)
    let pool = [...gw.participants];

    // Apply bonus entries (multiply entries for certain roles)
    if (gw.bonusEntries?.length > 0 && channel) {
      const expandedPool = [];
      for (const userId of pool) {
        const member = await channel.guild.members.fetch(userId).catch(() => null);
        let entries = 1;
        if (member) {
          for (const bonus of gw.bonusEntries) {
            if (member.roles.cache.has(bonus.roleId)) {
              entries = Math.max(entries, bonus.multiplier);
            }
          }
        }
        for (let i = 0; i < entries; i++) expandedPool.push(userId);
      }
      pool = expandedPool;
    }

    const winners = [];
    const shuffled = pool.sort(() => Math.random() - 0.5);
    const seen = new Set();
    for (const id of shuffled) {
      if (!seen.has(id)) { seen.add(id); winners.push(id); }
      if (winners.length >= gw.winnersCount) break;
    }

    gw.winners = winners;
    await gw.save();

    const winText = winners.length > 0
      ? winners.map(w => `<@${w}>`).join(', ')
      : tr('Nobody participated — no winner.');

    const resultEmbed = makeEmbed({
      color: Colors.brand,
      title: tr('🎊 Giveaway Ended!'),
      fields: [
        { name: tr('🎁 Prize'), value: gw.prize, inline: true },
        { name: tr('🏆 Winner(s) ({0})', winners.length), value: winText, inline: true },
        { name: tr('👤 Hosted by'), value: `<@${gw.hostedBy}>`, inline: true },
        { name: tr('👥 Participants'), value: `${gw.participants.length}`, inline: true },
      ],
    });

    if (message) await message.edit({ embeds: [resultEmbed], components: [] }).catch(() => {});

    if (winners.length > 0 && channel) {
      await channel.send({
        content: winners.map(w => `<@${w}>`).join(' '),
        embeds: [makeEmbed({
          color: Colors.brand,
          description: tr('🎊 Congratulations {0}!\nYou won **{1}**!', winners.map(w => `<@${w}>`).join(', '), gw.prize),
        })],
      }).catch(() => {});
    }
  } catch (e) {
    console.error('[Scheduler] finalizeGiveaway:', e.message);
  }
}

// ─── Reminders ────────────────────────────────────────────────────────────────
export async function checkReminders(client) {
  try {
    const { Reminder, ReminderEmbedTemplate } = await import('../models/index.js');
    const { buildReminderEmbed } = await import('../commands/utilities/reminder.js');

    const now = new Date();
    const due = await Reminder.find({ active: true, fireAt: { $lte: now } });

    for (const reminder of due) {
      try {
        await enterGuildLang(reminder.guildId);
        // Fetch custom template if needed
        let template = null;
        if (reminder.embedType === 'custom' && reminder.embedTemplateId) {
          template = await ReminderEmbedTemplate.findById(reminder.embedTemplateId).catch(() => null);
        }

        // Attach lang from guild config so embed is translated
        if (reminder.guildId) {
          try {
            const gc = await getGuild(reminder.guildId);
            reminder._lang = gc?.language ?? 'EN';
          } catch {}
        }
        const embed = buildReminderEmbed(reminder, template);

        // Send in channel or DM
        let sent = false;
        if (reminder.channelId) {
          for (const guild of client.guilds.cache.values()) {
            const ch = guild.channels.cache.get(reminder.channelId);
            if (ch) {
              await ch.send({ content: `<@${reminder.userId}>`, embeds: [embed] }).catch(() => {});
              sent = true;
              break;
            }
          }
        }
        if (!sent) {
          const user = await client.users.fetch(reminder.userId).catch(() => null);
          if (user) await user.send({ embeds: [embed] }).catch(() => {});
        }

        // Handle repeat or deactivate
        if (reminder.repeat && reminder.repeatType) {
          const next = new Date(reminder.fireAt);

          if (reminder.repeatType === 'daily') {
            next.setDate(next.getDate() + 1);
          } else if (reminder.repeatType === 'weekly') {
            next.setDate(next.getDate() + 7);
          }

          // Check if past end date
          if (reminder.repeatEndAt && next > reminder.repeatEndAt) {
            reminder.active = false;
          } else {
            reminder.fireAt = next;
          }
        } else {
          reminder.active = false;
        }

        await reminder.save();
      } catch (e) {
        console.error('[Scheduler] Reminder error:', e.message);
      }
    }
  } catch (e) {
    console.error('[Scheduler] checkReminders:', e.message);
  }
}

// ─── Birthdays: announced once a day, from 08:00 in the server's timezone ──────
export async function checkBirthdays(client) {
  const { Guild, Profile } = await import('../models/index.js');
  const guilds = await Guild.find({ birthdayChannelId: { $ne: null } }).lean();
  for (const g of guilds) {
    const guild = client.guilds.cache.get(g.guildId);
    const channel = guild?.channels.cache.get(g.birthdayChannelId);
    if (!channel) continue;
    let parts;
    try {
      parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: g.timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date()).map(p => [p.type, p.value]));
    } catch { continue; }
    if (Number(parts.hour) < 8) continue;
    const today = `${parts.year}-${parts.month}-${parts.day}`;
    const due = await Profile.find({ guildId: g.guildId, 'birthday.day': Number(parts.day), 'birthday.month': Number(parts.month), 'birthday.last': { $ne: today } });
    if (!due.length) continue;
    await enterGuildLang(g.guildId);
    for (const p of due) {
      p.birthday.last = today; await p.save();
      if (!guild.members.cache.has(p.userId) && !(await guild.members.fetch(p.userId).catch(() => null))) continue;
      await channel.send({ content: tr('🎂 Happy birthday <@{0}>! 🧀🎉', p.userId), allowedMentions: { users: [p.userId] } }).catch(() => {});
    }
  }
}
