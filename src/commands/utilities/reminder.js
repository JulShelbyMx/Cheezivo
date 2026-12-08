// src/commands/utilities/reminder.js
import {
  SlashCommandBuilder, EmbedBuilder,
  ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle,
  ChannelType,
} from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { t } from '../../locales/index.js';
import { Reminder, ReminderEmbedTemplate, getGuild } from '../../models/index.js';
import { tr } from '../../utils/lang.js';

const DAY_NAMES = () => [tr('Sunday'), tr('Monday'), tr('Tuesday'), tr('Wednesday'), tr('Thursday'), tr('Friday'), tr('Saturday')];

// Parse "1d", "2h30m", "30m", "1w" etc into ms
function parseDurationToMs(str) {
  const map = { w: 7*24*60*60*1000, d: 24*60*60*1000, h: 3600*1000, m: 60*1000 };
  let total = 0;
  const matches = str.matchAll(/(\d+)(w|d|h|m)/g);
  for (const [, n, unit] of matches) total += parseInt(n) * map[unit];
  return total || null;
}

// Parse date string into UTC Date.
// Supports:
//   "2h30m" "1d" "30m"                         → relative duration
//   "20/03/2026 23:33"                          → uses server timezone
//   "20/03/2026 23:33 UTC+1"                    → explicit offset
//   "20/03/2026 23:33 UTC-5"                    → explicit offset
//   "20/03/2026 23:33 UTC+5:30"                 → explicit offset with minutes
function parseDate(str, timezone = 'UTC') {
  // Strip and check for explicit inline UTC offset: "UTC+1", "UTC-5", "UTC+5:30"
  const inlineOffset = str.match(/UTC([+-])(\d{1,2})(?::(\d{2}))?\s*$/i);
  let resolvedTimezone = timezone;

  if (inlineOffset) {
    // Parse inline offset into an IANA-like fixed offset
    const sign    = inlineOffset[1] === '+' ? 1 : -1;
    const hours   = parseInt(inlineOffset[2]);
    const minutes = parseInt(inlineOffset[3] ?? '0');
    const totalMinutes = sign * (hours * 60 + minutes);
    // Convert to Etc/GMT format (note: Etc/GMT sign is INVERTED)
    // Etc/GMT+1 = UTC-1, Etc/GMT-1 = UTC+1
    const etcSign = totalMinutes >= 0 ? '-' : '+';
    const etcHours = Math.abs(Math.floor(totalMinutes / 60));
    const etcMins  = Math.abs(totalMinutes % 60);
    if (etcMins === 0) {
      resolvedTimezone = `Etc/GMT${etcSign}${etcHours}`;
    } else {
      // Etc/GMT doesn't support minutes — fall back to manual offset
      resolvedTimezone = null;
      // We'll use direct math below
      const cleanStr = str.replace(/\s*UTC[+-][\d:]+\s*$/i, '').trim();
      const full = cleanStr.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\s+(\d{1,2}):(\d{2})$/);
      if (!full) return null;
      const [, d, mo, y, h, mi] = full;
      const year = y ? parseInt(y) : new Date().getFullYear();
      const utcMs = Date.UTC(year, parseInt(mo)-1, parseInt(d), parseInt(h), parseInt(mi)) - totalMinutes * 60000;
      return isNaN(utcMs) ? null : new Date(utcMs);
    }
    str = str.replace(/\s*UTC[+-][\d:]+\s*$/i, '').trim();
  }

  const full = str.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?\s+(\d{1,2}):(\d{2})$/);
  if (!full) return null;
  const [, d, mo, y, h, mi] = full;
  const year = y ? parseInt(y) : new Date().getFullYear();
  const month = parseInt(mo) - 1;
  const day   = parseInt(d);
  const hour  = parseInt(h);
  const minute = parseInt(mi);

  try {
    const isoStr = `${year}-${String(month+1).padStart(2,'0')}-${String(day).padStart(2,'0')}T${String(hour).padStart(2,'0')}:${String(minute).padStart(2,'0')}:00`;
    const tempDate = new Date(isoStr + 'Z');
    const formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: resolvedTimezone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(tempDate);
    const tzYear   = parseInt(parts.find(p => p.type === 'year').value);
    const tzMonth  = parseInt(parts.find(p => p.type === 'month').value) - 1;
    const tzDay    = parseInt(parts.find(p => p.type === 'day').value);
    const tzHour   = parseInt(parts.find(p => p.type === 'hour').value);
    const tzMinute = parseInt(parts.find(p => p.type === 'minute').value);
    const tzSecond = parseInt(parts.find(p => p.type === 'second').value);
    const utcLocal = Date.UTC(tzYear, tzMonth, tzDay, tzHour, tzMinute, tzSecond);
    const offsetMs = tempDate.getTime() - utcLocal;
    const userLocalMs = Date.UTC(year, month, day, hour, minute, 0);
    const result = new Date(userLocalMs + offsetMs);
    return isNaN(result.getTime()) ? null : result;
  } catch {
    return null;
  }
}

function buildReminderEmbed(reminder, template) {
  if (reminder.embedType === 'custom' && template) {
    const e = new EmbedBuilder()
      .setDescription(reminder.content)
      .setTimestamp();
    try { e.setColor(template.color ?? '#F5C542'); } catch {}
    if (template.title)       e.setTitle(template.title);
    if (template.footer)      e.setFooter({ text: template.footer });
    if (template.thumbnail)   e.setThumbnail(template.thumbnail);
    if (template.image)       e.setImage(template.image);
    return e;
  }
  // Default embed
  return new EmbedBuilder()
    .setColor(Colors.brand)
    .setTitle(tr('⏰ Reminder!'))
    .setDescription(reminder.content)
    .setFooter({ text: reminder.repeat ? tr('🔁 Repeating reminder') : tr('📌 One-time reminder') })
    .setTimestamp();
}

export default {
  data: new SlashCommandBuilder()
    .setName('reminder')
    .setDescription('Manage your reminders')

    .addSubcommand(s => s
      .setName('set')
      .setDescription('Create a new reminder')
      .addStringOption(o => o.setName('message').setDescription('What to remind you of').setRequired(true))
      .addStringOption(o => o.setName('when').setDescription('Ex: "2h30m", "1d", "20/03/2026 23:33", "20/03/2026 23:33 UTC+1"').setRequired(true))
      .addChannelOption(o => o.setName('channel').setDescription('Channel to send reminder in (default: here)').addChannelTypes(ChannelType.GuildText))
      .addStringOption(o => o.setName('repeat').setDescription('Repeat: daily, weekly, or leave empty for one-time').addChoices(
        { name: '📅 Every day', value: 'daily' },
        { name: '📅 Every week (same day)', value: 'weekly' },
      ))
      .addStringOption(o => o.setName('repeat_until').setDescription('Stop repeating after this date: DD/MM/YYYY'))
      .addStringOption(o => o.setName('embed').setDescription('Embed style: default or the name of a saved custom embed')))

    .addSubcommand(s => s
      .setName('list')
      .setDescription('See all your active reminders'))

    .addSubcommand(s => s
      .setName('cancel')
      .setDescription('Cancel a reminder')
      .addStringOption(o => o.setName('id').setDescription('Reminder ID (from /reminder list)').setRequired(true)))

    .addSubcommand(s => s
      .setName('embed')
      .setDescription('Manage custom embed templates for reminders')
      .addStringOption(o => o.setName('action').setDescription('Action').setRequired(true).addChoices(
        { name: '➕ Create a new embed template', value: 'create' },
        { name: '📋 List my saved embeds',        value: 'list'   },
        { name: '🗑️ Delete an embed template',    value: 'delete' },
      ))
      .addStringOption(o => o.setName('name').setDescription('Template name (for delete)'))
      .addStringOption(o => o.setName('title').setDescription('Embed title (for create)'))
      .addStringOption(o => o.setName('color').setDescription('Hex color e.g. #FF5500 (for create)'))
      .addStringOption(o => o.setName('footer').setDescription('Footer text (for create)'))
      .addStringOption(o => o.setName('thumbnail').setDescription('Thumbnail URL (for create)'))
      .addStringOption(o => o.setName('image').setDescription('Large image URL (for create)'))),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();

    // ── SET ───────────────────────────────────────────────────────────────────
    if (sub === 'set') {
      await interaction.deferReply({ ephemeral: true });

      const message    = interaction.options.getString('message');
      const whenStr    = interaction.options.getString('when');
      const channel    = interaction.options.getChannel('channel') ?? interaction.channel;
      const repeatType = interaction.options.getString('repeat') ?? null;
      const untilStr   = interaction.options.getString('repeat_until');
      const embedName  = interaction.options.getString('embed');

      // Parse when
      let fireAt;
      const ms = parseDurationToMs(whenStr);
      if (ms) {
        fireAt = new Date(Date.now() + ms);
      } else {
        // Get guild timezone from DB
        const guildCfg = interaction.guild ? await getGuild(interaction.guild.id) : null;
        const timezone = guildCfg?.timezone ?? 'UTC';
        fireAt = parseDate(whenStr, timezone);
      }
      if (!fireAt || fireAt <= new Date()) {
        return interaction.editReply({ embeds: [err(tr('Invalid or past date/time. Use formats like `2h30m`, `1d`, or `25/12/2025 18:00`'))] });
      }

      // Parse repeat_until
      let repeatEndAt = null;
      if (untilStr) {
        const untilMatch = untilStr.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/);
        if (untilMatch) {
          const [, d, mo, y] = untilMatch;
          const gc2 = interaction.guild ? await getGuild(interaction.guild.id) : null;
          repeatEndAt = parseDate(`${d}/${mo}/${y ?? new Date().getFullYear()} 23:59`, gc2?.timezone ?? 'UTC');
        }
      }

      // Find custom embed template if specified
      let embedType = 'default';
      let embedTemplateId = null;
      if (embedName && embedName.toLowerCase() !== 'default') {
        const tpl = await ReminderEmbedTemplate.findOne({ userId: interaction.user.id, name: { $regex: new RegExp(`^${embedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, 'i') } });
        if (!tpl) return interaction.editReply({ embeds: [err(tr('Embed template `{0}` not found. Use `/reminder embed list` to see your saved embeds.', embedName))] });
        embedType = 'custom';
        embedTemplateId = tpl._id.toString();
      }

      // Hardening: cap active reminders per user (anti-abuse)
      if (await Reminder.countDocuments({ userId: interaction.user.id, active: true }) >= 25) {
        return interaction.editReply({ embeds: [err(tr('You already have 25 active reminders. Cancel one first.'))] });
      }
      const reminder = await Reminder.create({
        userId:    interaction.user.id,
        guildId:   interaction.guild?.id,
        channelId: channel.id,
        content:   message,
        fireAt,
        repeat:    !!repeatType,
        repeatType,
        repeatEndAt,
        embedType,
        embedTemplateId,
      });

      const idShort = reminder._id.toString().slice(-6);
      const fields = [
        { name: tr('📝 Message'), value: message, inline: false },
        { name: tr('⏰ Fires at'), value: `<t:${Math.floor(fireAt.getTime()/1000)}:F> (<t:${Math.floor(fireAt.getTime()/1000)}:R>)`, inline: true },
        { name: tr('📣 Channel'), value: `<#${channel.id}>`, inline: true },
        { name: tr('🎨 Embed'),   value: embedType === 'custom' ? tr('Custom: `{0}`', embedName) : tr('Default'), inline: true },
      ];
      if (repeatType) {
        fields.push({ name: tr('🔁 Repeat'), value: repeatType === 'daily' ? tr('Every day') : tr('Every week'), inline: true });
        if (repeatEndAt) fields.push({ name: tr('🛑 Until'), value: `<t:${Math.floor(repeatEndAt.getTime()/1000)}:D>`, inline: true });
      }
      fields.push({ name: tr('🆔 Reminder ID'), value: `\`${idShort}\``, inline: true });

      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.success,
        title: tr('✅ Reminder set!'),
        fields,
      })] });
    }

    // ── LIST ──────────────────────────────────────────────────────────────────
    if (sub === 'list') {
      await interaction.deferReply({ ephemeral: true });
      const reminders = await Reminder.find({ userId: interaction.user.id, active: true }).sort({ fireAt: 1 }).limit(10);
      if (!reminders.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('You have no active reminders. Use `/reminder set` to create one!') })] });

      const fields = reminders.map(r => ({
        name: `\`${r._id.toString().slice(-6)}\` ${r.repeat ? '🔁' : '📌'} ${r.content.slice(0, 50)}${r.content.length > 50 ? '...' : ''}`,
        value: `<t:${Math.floor(r.fireAt.getTime()/1000)}:R> in <#${r.channelId}>${r.repeat ? ` • Repeats ${r.repeatType}` : ''}`,
        inline: false,
      }));

      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('⏰ Your Reminders ({0})', reminders.length), fields })] });
    }

    // ── CANCEL ────────────────────────────────────────────────────────────────
    if (sub === 'cancel') {
      await interaction.deferReply({ ephemeral: true });
      const id = interaction.options.getString('id');
      // Find by last 6 chars of _id
      const reminders = await Reminder.find({ userId: interaction.user.id, active: true });
      const match = reminders.find(r => r._id.toString().slice(-6) === id);
      if (!match) return interaction.editReply({ embeds: [err(tr('Reminder `{0}` not found. Use `/reminder list` to see your IDs.', id))] });
      match.active = false;
      await match.save();
      return interaction.editReply({ embeds: [ok(tr('Reminder `{0}` cancelled.', id))] });
    }

    // ── EMBED ─────────────────────────────────────────────────────────────────
    if (sub === 'embed') {
      await interaction.deferReply({ ephemeral: true });
      const action = interaction.options.getString('action');

      if (action === 'list') {
        const templates = await ReminderEmbedTemplate.find({ userId: interaction.user.id });
        if (!templates.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('No custom embed templates yet. Use `/reminder embed action:Create` to create one!') })] });
        const fields = templates.map(t => ({
          name: `📋 \`${t.name}\``,
          value: [
            t.title ? tr('**Title:** {0}', t.title) : '',
            t.color ? tr('**Color:** `{0}`', t.color) : '',
            t.footer ? tr('**Footer:** {0}', t.footer) : '',
          ].filter(Boolean).join('\n') || tr('*No preview fields set*'),
          inline: true,
        }));
        return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🎨 Your Embed Templates ({0})', templates.length), fields })] });
      }

      if (action === 'create') {
        const color     = interaction.options.getString('color') ?? '#F5C542';
        const title     = interaction.options.getString('title');
        const footer    = interaction.options.getString('footer');
        const thumbnail = interaction.options.getString('thumbnail');
        const image     = interaction.options.getString('image');

        // Auto-name it
        const count = await ReminderEmbedTemplate.countDocuments({ userId: interaction.user.id });
        const name = tr('Embed #{0}', count + 1);

        const tpl = await ReminderEmbedTemplate.create({
          userId: interaction.user.id,
          name, color, title, footer, thumbnail, image,
        });

        // Preview
        const preview = new EmbedBuilder().setDescription(tr('*(Your reminder message will appear here)*')).setTimestamp();
        try { preview.setColor(color); } catch {}
        if (title)     preview.setTitle(title);
        if (footer)    preview.setFooter({ text: footer });
        if (thumbnail) preview.setThumbnail(thumbnail);
        if (image)     preview.setImage(image);

        return interaction.editReply({
          embeds: [
            makeEmbed({ color: Colors.success, description: tr('✅ Embed template saved as **`{0}`**!\nUse it with: `/reminder set embed:{1}`', name, name) }),
            preview,
          ],
        });
      }

      if (action === 'delete') {
        const name = interaction.options.getString('name');
        if (!name) return interaction.editReply({ embeds: [err(tr('Please provide the template name to delete.'))] });
        const deleted = await ReminderEmbedTemplate.findOneAndDelete({ userId: interaction.user.id, name: { $regex: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, 'i') } });
        if (!deleted) return interaction.editReply({ embeds: [err(tr('Template `{0}` not found.', name))] });
        return interaction.editReply({ embeds: [ok(tr('Template `{0}` deleted.', name))] });
      }
    }
  },
};

// Export for scheduler use
export { buildReminderEmbed };
