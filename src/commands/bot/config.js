// src/commands/bot/config.js
import setupCmd from './setup.js';
import {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType,
  ActionRowBuilder, StringSelectMenuBuilder, EmbedBuilder,
} from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { SUPPORTED_LANGUAGES } from '../../locales/index.js';
import { getGuild } from '../../models/index.js';
import { LOG_EVENTS, LOG_KEYS } from '../../utils/logEvents.js';
import { tFor, setCachedLang, tr } from '../../utils/lang.js';
import { isOwner } from '../../utils/permissions.js';

// ── helpers ───────────────────────────────────────────────────────────────────
const langLabel = code => SUPPORTED_LANGUAGES.find(l => l.code === (code ?? 'EN'))?.label ?? '🇬🇧 English';
const bool = v => (v ?? true) ? '✅' : '❌';

function hasAdminAccess(interaction, cfg) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('Administrator')) return true;
  const adminRoles = cfg.adminRoles ?? [];
  return adminRoles.some(r => interaction.member.roles.cache.has(r));
}

// ── Category embeds ───────────────────────────────────────────────────────────
function menuEmbed() {
  return makeEmbed({
    color: Colors.brand,
    title: tr('🧀 Cheezivo — Configuration'),
    description: tr('Select a category below to configure it.'),
    fields: [
      { name: tr('👤 Admin Roles'),     value: tr('Set who can use admin commands'), inline: true },
      { name: tr('📋 Logs'),            value: tr('Message/member event logging'),   inline: true },
      { name: tr('👋 Welcome'),         value: tr('Welcome & goodbye messages'),     inline: true },
      { name: tr('🤖 AutoMod'),         value: tr('Auto moderation rules'),          inline: true },
      { name: tr('🛡️ Anti-Raid'),      value: tr('Anti-raid protection'),           inline: true },
      { name: tr('💡 Suggestions'),     value: tr('Suggestion channel'),             inline: true },
      { name: tr('🔊 Auto-Channels'),   value: tr('Temp voice channels'),            inline: true },
      { name: tr('⌨️ Prefix'),          value: tr('Legacy text command prefix'),     inline: true },
      { name: tr('🌐 Language'),        value: tr('Bot language for this server'),   inline: true },
    ],
  });
}

function menuRow() {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('config_menu')
      .setPlaceholder(tr('Choose a category...'))
      .addOptions([
        { label: tr('👤 Admin Roles'),   value: 'adminroles',   description: tr('Set who can use admin commands') },
        { label: tr('📋 Logs'),          value: 'logs',         description: tr('Configure logging channel and events') },
        { label: tr('👋 Welcome'),       value: 'welcome',      description: tr('Welcome & goodbye messages') },
        { label: tr('🤖 AutoMod'),       value: 'automod',      description: tr('Automatic moderation rules') },
        { label: tr('🛡️ Anti-Raid'),    value: 'antiraid',     description: tr('Anti-raid protection') },
        { label: tr('💡 Suggestions'),   value: 'suggestions',  description: tr('Suggestion channel setup') },
        { label: tr('🔊 Auto-Channels'), value: 'autochannels', description: tr('Temporary voice channels') },
        { label: tr('⌨️ Prefix'),        value: 'prefix',       description: tr('Text command prefix') },
        { label: tr('🌐 Language'),      value: 'language',     description: tr('Bot language for this server') },
        { label: tr('📊 Status'),        value: 'status',       description: tr('View full server config') },
      ])
  );
}

// ── Status embed ──────────────────────────────────────────────────────────────
function statusEmbed(cfg, guild) {
  const ac = cfg.autoChannels ?? [];
  const adminRoles = cfg.adminRoles ?? [];
  return makeEmbed({
    color: Colors.brand,
    title: `🧀 Cheezivo — ${guild.name}`,
    thumbnail: guild.iconURL(),
    fields: [
      { name: tr('👤 Admin Roles'),    value: adminRoles.length > 0 ? adminRoles.map(r => `<@&${r}>`).join(' ') : tr('None (Admins only)'), inline: false },
      { name: tr('⌨️ Prefix'),        value: `\`${cfg.prefix ?? '!'}\``,                                             inline: true },
      { name: tr('📋 Logs'),          value: cfg.logs?.enabled ? `<#${cfg.logs.channelId}>` : tr('❌ Off'),              inline: true },
      { name: tr('👋 Welcome'),       value: cfg.welcome?.enabled ? `<#${cfg.welcome.channelId}>` : tr('❌ Off'),        inline: true },
      { name: tr('🚪 Goodbye'),       value: cfg.goodbye?.enabled ? `<#${cfg.goodbye.channelId}>` : tr('❌ Off'),        inline: true },
      { name: tr('🤖 AutoMod'),       value: cfg.automod?.enabled ? tr('✅ On') : tr('❌ Off'),                              inline: true },
      { name: tr('🛡️ Anti-Raid'),    value: cfg.antiraid?.enabled ? tr('✅ On') : tr('❌ Off'),                             inline: true },
      { name: tr('💡 Suggestions'),   value: cfg.suggestions?.enabled ? `<#${cfg.suggestions.channelId}>` : tr('❌ Off'), inline: true },
      { name: tr('🌐 Language'),      value: langLabel(cfg.language),                                                 inline: true },
      { name: tr('🔊 Auto-Channels'), value: ac.length > 0 ? ac.map(a => `<#${a.triggerId}>`).join(' ') : tr('None'),   inline: false },
    ],
  });
}

// ── Category info embeds ──────────────────────────────────────────────────────
function categoryEmbed(cat, cfg) {
  const embeds = {
    adminroles: makeEmbed({ color: Colors.brand, title: tr('👤 Admin Roles'), description:
      `${tr('**Current admin roles:**')}\n${(cfg.adminRoles ?? []).length > 0 ? (cfg.adminRoles).map(r => `<@&${r}>`).join('\n') : tr('None — only Discord Administrators can use admin commands.')}\n\n` +
      `${tr('**To add a role:**')} \`/config adminrole add role:@Role\`\n${tr('**To remove a role:**')} \`/config adminrole remove role:@Role\`` }),

    logs: makeEmbed({ color: Colors.brand, title: tr('📋 Logs'), fields: [
      { name: tr('Status'), value: cfg.logs?.enabled ? `✅ Active → <#${cfg.logs?.channelId}>` : tr('❌ Disabled'), inline: false },
      ...LOG_EVENTS.map(([k, label]) => ({ name: tr(label), value: bool(cfg.logs?.events?.[k] === true), inline: true })),
      { name: tr('How to configure'),  value: tr('`/config logs channel:#channel`\n`/config logs_events` to toggle events (none is on by default)\n`/config logs_disable`'), inline: false },
    ]}),

    welcome: makeEmbed({ color: Colors.brand, title: tr('👋 Welcome & Goodbye'), fields: [
      { name: tr('Welcome'),  value: cfg.welcome?.enabled  ? `✅ <#${cfg.welcome.channelId}>`  : tr('❌ Off'), inline: true },
      { name: tr('Goodbye'),  value: cfg.goodbye?.enabled  ? `✅ <#${cfg.goodbye.channelId}>`  : tr('❌ Off'), inline: true },
      { name: tr('Auto-roles'), value: (cfg.welcome?.autoroles ?? []).length > 0 ? cfg.welcome.autoroles.map(r => `<@&${r}>`).join(' ') : tr('None'), inline: false },
      { name: tr('How to configure'), value: '`/welcome join setup`\n`/welcome leave setup`\n`/welcome autoroles add`' },
    ]}),

    automod: makeEmbed({ color: Colors.brand, title: tr('🤖 AutoMod'), fields: [
      { name: tr('Status'),     value: cfg.automod?.enabled ? tr('✅ Active') : tr('❌ Disabled'), inline: true },
      { name: tr('Punishment'), value: cfg.automod?.punishment ?? 'warn', inline: true },
      { name: tr('Anti-Spam'),  value: bool(cfg.automod?.antiSpam?.enabled),   inline: true },
      { name: tr('Bad Words'),  value: bool(cfg.automod?.badWords?.enabled),   inline: true },
      { name: tr('Anti-Links'), value: bool(cfg.automod?.antiLinks?.enabled),  inline: true },
      { name: tr('Anti-Invites'), value: bool(cfg.automod?.antiInvites?.enabled), inline: true },
      { name: tr('Anti-Caps'),  value: bool(cfg.automod?.antiCaps?.enabled),   inline: true },
      { name: tr('How to configure'), value: '`/automod setup`\n`/automod rules`\n`/automod badwords`' },
    ]}),

    antiraid: makeEmbed({ color: Colors.brand, title: tr('🛡️ Anti-Raid'), fields: [
      { name: tr('Status'),    value: cfg.antiraid?.enabled ? tr('✅ Active') : tr('❌ Disabled'), inline: true },
      { name: tr('Threshold'), value: cfg.antiraid?.enabled ? `${cfg.antiraid.threshold} joins / ${cfg.antiraid.interval / 1000}s` : '-', inline: true },
      { name: tr('Action'),    value: cfg.antiraid?.action ?? '-', inline: true },
      { name: tr('How to configure'), value: '`/antiraid setup`\n`/antiraid lockdown`' },
    ]}),

    suggestions: makeEmbed({ color: Colors.brand, title: tr('💡 Suggestions'), fields: [
      { name: tr('Status'),  value: cfg.suggestions?.enabled ? `✅ <#${cfg.suggestions.channelId}>` : tr('❌ Off'), inline: true },
      { name: tr('Threads'), value: bool(cfg.suggestions?.threadEnabled), inline: true },
      { name: tr('How to configure'), value: '`/config suggestions channel:#channel`\n`/config suggestions disable`' },
    ]}),

    autochannels: makeEmbed({ color: Colors.brand, title: tr('🔊 Auto Voice Channels'), fields: [
      { name: tr('Triggers'), value: (cfg.autoChannels ?? []).length > 0 ? cfg.autoChannels.map(a => `<#${a.triggerId}> → \`${a.nameTemplate}\``).join('\n') : tr('None configured'), inline: false },
      { name: tr('How to configure'), value: '`/config autochannel trigger:#voice`\n`/config autochannel_remove trigger:#voice`' },
    ]}),

    language: makeEmbed({ color: Colors.brand, title: tr('🌐 Language'), description:
      `${tr('Current language:')} **${langLabel(cfg.language)}**\n\n${tr('Available:')} ${SUPPORTED_LANGUAGES.map(l => l.label).join(' · ')}\n\n${tr('How to change:')} \`/config language lang:Français\``, footer: tr('Default: English') }),

    prefix: makeEmbed({ color: Colors.brand, title: tr('⌨️ Prefix'), description:
      `${tr('Current prefix:')} \`${cfg.prefix ?? '!'}\`\n\n${tr('How to change:')} \`/config prefix new_prefix:?\`` }),
  };
  return embeds[cat] ?? menuEmbed();
}

export default {
  data: new SlashCommandBuilder()
    .setName('config')
    .setDescription('Cheezivo server configuration')

    // Admin roles
    .addSubcommand(s => s
      .setName('adminrole')
      .setDescription('Add or remove an admin role')
      .addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true)
        .addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }))
      .addRoleOption(o => o.setName('role').setDescription('The role').setRequired(true)))

    // Logs
    .addSubcommand(s => s
      .setName('logs')
      .setDescription('Set the logs channel')
      .addChannelOption(o => o.setName('channel').setDescription('Log channel').setRequired(true).addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(s => s
      .setName('logs_events')
      .setDescription('Toggle individual log events')
      .addStringOption(o => o.setName('event').setDescription('Event to toggle').setRequired(true).addChoices(
        { name: '✅ ALL events', value: 'all' },
        ...LOG_EVENTS.map(([value, name]) => ({ name, value })),
      ))
      .addBooleanOption(o => o.setName('enabled').setDescription('Enable or disable').setRequired(true)))
    .addSubcommand(s => s.setName('logs_disable').setDescription('Disable all logging'))

    // Suggestions
    .addSubcommand(s => s
      .setName('suggestions')
      .setDescription('Configure the suggestions channel')
      .addChannelOption(o => o.setName('channel').setDescription('Channel for suggestions').setRequired(true).addChannelTypes(ChannelType.GuildText))
      .addBooleanOption(o => o.setName('threads').setDescription('Create a thread per suggestion?')))
    .addSubcommand(s => s.setName('suggestions_disable').setDescription('Disable suggestions'))

    // Auto voice channels
    .addSubcommand(s => s
      .setName('autochannel')
      .setDescription('Set a trigger voice channel for auto-channels')
      .addChannelOption(o => o.setName('trigger').setDescription('Trigger voice channel').setRequired(true).addChannelTypes(ChannelType.GuildVoice))
      .addStringOption(o => o.setName('name_template').setDescription("Channel name — use {user} or {username}")))
    .addSubcommand(s => s
      .setName('autochannel_remove')
      .setDescription('Remove an auto-channel trigger')
      .addChannelOption(o => o.setName('trigger').setDescription('Trigger channel').setRequired(true)))

    // Prefix
    .addSubcommand(s => s
      .setName('prefix')
      .setDescription('Set the text command prefix')
      .addStringOption(o => o.setName('new_prefix').setDescription('New prefix').setRequired(true).setMaxLength(5)))

    // Language
    .addSubcommand(s => s
      .setName('language')
      .setDescription('Set the bot language for this server')
      .addStringOption(o => o.setName('lang').setDescription('Language').setRequired(true).addChoices(
        { name: '🇬🇧 English',   value: 'EN' },
        { name: '🇫🇷 Français',  value: 'FR' },
        { name: '🇪🇸 Español',   value: 'ES' },
        { name: '🇩🇪 Deutsch',   value: 'DE' },
        { name: '🇮🇹 Italiano',  value: 'IT' },
        { name: '🇧🇷 Português', value: 'PT' },
      )))

    // Timezone
    .addSubcommand(s => s
      .setName('timezone')
      .setDescription('Set the server timezone (used for reminders)')
      .addStringOption(o => o.setName('tz').setDescription('Timezone').setRequired(true).addChoices(
        { name: 'UTC+0  — London, Lisbon, Accra',              value: 'Europe/London'     },
        { name: 'UTC+1  — Paris, Berlin, Rome, Madrid',        value: 'Europe/Paris'      },
        { name: 'UTC+2  — Athens, Cairo, Helsinki',             value: 'Europe/Athens'     },
        { name: 'UTC+3  — Moscow, Istanbul, Riyadh',            value: 'Europe/Moscow'     },
        { name: 'UTC+4  — Dubai, Baku',                         value: 'Asia/Dubai'        },
        { name: 'UTC+5  — Karachi, Tashkent',                   value: 'Asia/Karachi'      },
        { name: 'UTC+5:30 — Mumbai, New Delhi',                 value: 'Asia/Kolkata'      },
        { name: 'UTC+7  — Bangkok, Jakarta',                    value: 'Asia/Bangkok'      },
        { name: 'UTC+8  — Beijing, Singapore, Perth',           value: 'Asia/Singapore'    },
        { name: 'UTC+9  — Tokyo, Seoul',                        value: 'Asia/Tokyo'        },
        { name: 'UTC+10 — Sydney, Melbourne',                   value: 'Australia/Sydney'  },
        { name: 'UTC-5  — New York, Toronto, Bogotá',           value: 'America/New_York'  },
        { name: 'UTC-6  — Chicago, Mexico City, Dallas',        value: 'America/Chicago'   },
        { name: 'UTC-7  — Denver, Phoenix',                     value: 'America/Denver'    },
        { name: 'UTC-8  — Los Angeles, Vancouver',              value: 'America/Los_Angeles'},
        { name: 'UTC-3  — Buenos Aires, São Paulo',             value: 'America/Sao_Paulo' },
      )))

    // Main menu
    .addSubcommand(s => s.setName('menu').setDescription('Open the interactive dashboard (same as /setup)')),

  async execute(interaction) {
    const cfg = await getGuild(interaction.guild.id);
    if (!hasAdminAccess(interaction, cfg)) {
      return interaction.reply({ embeds: [err(tr("You don't have permission to use this command."))], ephemeral: true });
    }

    // /config menu is now the same interactive dashboard as /setup (one single place for everything).
    if (interaction.options.getSubcommand() === 'menu') return setupCmd.execute(interaction);

    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();

    // ── MENU ──────────────────────────────────────────────────────────────────
    if (sub === 'menu') {
      return interaction.editReply({ embeds: [menuEmbed()], components: [menuRow()] });
    }

    // ── ADMIN ROLES ───────────────────────────────────────────────────────────
    if (sub === 'adminrole') {
      const action = interaction.options.getString('action');
      const role   = interaction.options.getRole('role');
      if (!cfg.adminRoles) cfg.adminRoles = [];
      if (action === 'add') {
        if (!cfg.adminRoles.includes(role.id)) cfg.adminRoles.push(role.id);
        cfg.markModified('adminRoles');
        await cfg.save();
        return interaction.editReply({ embeds: [ok(tr('{0} added as admin role. Members with this role can now use all admin commands.', `<@&${role.id}>`))] });
      } else {
        cfg.adminRoles = cfg.adminRoles.filter(r => r !== role.id);
        cfg.markModified('adminRoles');
        await cfg.save();
        return interaction.editReply({ embeds: [ok(tr('{0} removed from admin roles.', `<@&${role.id}>`))] });
      }
    }

    // ── LOGS ──────────────────────────────────────────────────────────────────
    if (sub === 'logs') {
      const channel = interaction.options.getChannel('channel');
      if (!cfg.logs) cfg.logs = { enabled: false, events: {} };
      cfg.logs.enabled   = true;
      cfg.logs.channelId = channel.id;
      if (!cfg.logs.events) cfg.logs.events = {};
      cfg.markModified('logs');
      await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Logs enabled in {0}!\nNo event is on yet: use `/config logs_events` (choose « ALL events » to turn everything on).', `<#${channel.id}>`))] });
    }
    if (sub === 'logs_events') {
      const event   = interaction.options.getString('event');
      const enabled = interaction.options.getBoolean('enabled');
      if (!cfg.logs) cfg.logs = { enabled: false, events: {} };
      if (!cfg.logs.events) cfg.logs.events = {};
      for (const k of (event === 'all' ? LOG_KEYS : [event])) cfg.logs.events[k] = enabled;
      cfg.markModified('logs');
      await cfg.save();
      const label = event === 'all' ? tr('ALL events') : tr(LOG_EVENTS.find(([k]) => k === event)?.[1] ?? event);
      return interaction.editReply({ embeds: [ok(tr('Event **{0}** {1}', label, enabled ? tr('enabled ✅') : tr('disabled ❌')))] });
    }
    if (sub === 'logs_disable') {
      cfg.logs = { ...(cfg.logs ?? {}), enabled: false };
      cfg.markModified('logs'); await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Logging disabled.'))] });
    }

    // ── SUGGESTIONS ───────────────────────────────────────────────────────────
    if (sub === 'suggestions') {
      const channel = interaction.options.getChannel('channel');
      const threads = interaction.options.getBoolean('threads');
      if (!cfg.suggestions) cfg.suggestions = {};
      cfg.suggestions.enabled   = true;
      cfg.suggestions.channelId = channel.id;
      if (threads !== null) cfg.suggestions.threadEnabled = threads;
      cfg.markModified('suggestions'); await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Suggestions → {0}\nThreads: {1}', `<#${channel.id}>`, (threads ?? cfg.suggestions.threadEnabled ?? true) ? tr('Yes') : tr('No')))] });
    }
    if (sub === 'suggestions_disable') {
      cfg.suggestions = { ...(cfg.suggestions ?? {}), enabled: false };
      cfg.markModified('suggestions'); await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Suggestions disabled.'))] });
    }

    // ── AUTO CHANNELS ─────────────────────────────────────────────────────────
    if (sub === 'autochannel') {
      const trigger  = interaction.options.getChannel('trigger');
      const template = interaction.options.getString('name_template') ?? "{user}'s Channel";
      if (!cfg.autoChannels) cfg.autoChannels = [];
      const idx = cfg.autoChannels.findIndex(ac => ac.triggerId === trigger.id);
      const data = { triggerId: trigger.id, categoryId: trigger.parentId, nameTemplate: template, userLimit: 0 };
      if (idx !== -1) cfg.autoChannels[idx] = data; else cfg.autoChannels.push(data);
      cfg.markModified('autoChannels'); await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Auto-channel trigger set! When someone joins {0}, a new channel `{1}` will be created.', `<#${trigger.id}>`, template))] });
    }
    if (sub === 'autochannel_remove') {
      const trigger = interaction.options.getChannel('trigger');
      if (!cfg.autoChannels) return interaction.editReply({ embeds: [err(tr('No auto-channels configured.'))] });
      cfg.autoChannels = cfg.autoChannels.filter(ac => ac.triggerId !== trigger.id);
      cfg.markModified('autoChannels'); await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Auto-channel trigger removed.'))] });
    }

    // ── LANGUAGE ──────────────────────────────────────────────────────────────
    if (sub === 'language') {
      const lang = interaction.options.getString('lang');
      cfg.language = lang;
      await cfg.save();
      setCachedLang(interaction.guildId, lang);
      const T = await tFor(interaction);
      const note = lang === 'EN' ? '' : `\n${T('lang_partial')}`;
      return interaction.editReply({ embeds: [ok(T('lang_set', { label: langLabel(lang) }) + note)] });
    }

    // ── TIMEZONE ──────────────────────────────────────────────────────────────
    if (sub === 'timezone') {
      const tz = interaction.options.getString('tz');
      cfg.timezone = tz;
      await cfg.save();
      const now = new Date().toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
      return interaction.editReply({ embeds: [ok(tr('Timezone set to **{0}**!\nCurrent time there: **{1}**', tz, now))] });
    }

    // ── PREFIX ────────────────────────────────────────────────────────────────
    if (sub === 'prefix') {
      const prefix = interaction.options.getString('new_prefix');
      cfg.prefix = prefix; await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Prefix set to `{0}`', prefix))] });
    }
  },

  // ── Handle select menu ─────────────────────────────────────────────────────
  async handleSelect(interaction) {
    const cfg = await getGuild(interaction.guild.id);
    if (!hasAdminAccess(interaction, cfg)) {
      return interaction.reply({ embeds: [err(tr("You don't have permission."))], ephemeral: true });
    }
    const cat = interaction.values[0];
    if (cat === 'status') {
      return interaction.update({ embeds: [statusEmbed(cfg, interaction.guild)], components: [menuRow()] });
    }
    return interaction.update({ embeds: [categoryEmbed(cat, cfg)], components: [menuRow()] });
  },
};
