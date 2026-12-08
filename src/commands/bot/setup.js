// src/commands/bot/setup.js — interactive dashboard: configure the bot with menus & buttons, no slash options.
import {
  SlashCommandBuilder, ActionRowBuilder, StringSelectMenuBuilder, ChannelSelectMenuBuilder, RoleSelectMenuBuilder,
  ButtonBuilder, ButtonStyle, ChannelType, ComponentType,
} from 'discord.js';
import { makeEmbed, Colors, err } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { tr, tFor, setCachedLang, runInGuildLang } from '../../utils/lang.js';
import { hasPerm } from '../../utils/permissions.js';
import { SUPPORTED_LANGUAGES } from '../../locales/index.js';
import { buildJoinMessage } from '../../handlers/joinCard.js';

const labelOf = (code) => SUPPORTED_LANGUAGES.find(l => l.code === (code ?? 'EN'))?.label ?? '🇬🇧 English';
const onOff = (v) => (v ? '✅' : '❌');
const ch = (id) => (id ? `<#${id}>` : '—');
const roles = (ids) => (ids?.length ? ids.map(r => `<@&${r}>`).join(' ') : '—');
const TEXT = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

// Toggle buttons: id → [label, getter, setter]
const TOGGLES = {
  welcome:  { label: () => tr('Welcome'),   get: c => c.welcome?.enabled,   set: (c, v) => { c.welcome.enabled = v; } },
  logs:     { label: () => tr('Logs'),      get: c => c.logs?.enabled,      set: (c, v) => { c.logs.enabled = v; } },
  automod:  { label: () => tr('AutoMod'),   get: c => c.automod?.enabled,   set: (c, v) => { c.automod.enabled = v; } },
  antiraid: { label: () => tr('Anti-raid'), get: c => c.antiraid?.enabled,  set: (c, v) => { c.antiraid.enabled = v; } },
  levels:   { label: () => tr('Levels'),    get: c => c.levels?.enabled,    set: (c, v) => { c.levels.enabled = v; } },
};

function homeView(cfg) {
  const embed = makeEmbed({
    color: Colors.brand,
    title: tr('🧀 Cheezivo — Setup'),
    description: tr('Configure your server with the menu and the buttons below. Everything is saved instantly.'),
    fields: [
      { name: tr('🌐 Language'), value: labelOf(cfg.language), inline: true },
      { name: tr('👋 Welcome'), value: `${onOff(cfg.welcome?.enabled)} ${ch(cfg.welcome?.channelId)}`, inline: true },
      { name: tr('🚪 Goodbye'), value: `${onOff(cfg.goodbye?.enabled)} ${ch(cfg.goodbye?.channelId)}`, inline: true },
      { name: tr('📜 Logs'), value: `${onOff(cfg.logs?.enabled)} ${ch(cfg.logs?.channelId)}`, inline: true },
      { name: tr('⭐ Levels'), value: `${onOff(cfg.levels?.enabled)} ${ch(cfg.levels?.channelId)}`, inline: true },
      { name: tr('💡 Suggestions'), value: `${onOff(cfg.suggestions?.enabled)} ${ch(cfg.suggestions?.channelId)}`, inline: true },
      { name: tr('🤖 AutoMod'), value: onOff(cfg.automod?.enabled), inline: true },
      { name: tr('🛡️ Anti-raid'), value: onOff(cfg.antiraid?.enabled), inline: true },
      { name: tr('🛠️ Staff roles'), value: roles(cfg.adminRoles), inline: false },
      { name: tr('🎭 Auto-roles'), value: roles(cfg.welcome?.autoroles), inline: false },
    ],
    footer: tr('Advanced options: /config, /automod, /antiraid, /welcome'),
  });
  const menu = new StringSelectMenuBuilder().setCustomId('setup:area').setPlaceholder(tr('⚙️ What do you want to configure?')).addOptions([
    { label: tr('Language'), emoji: '🌐', value: 'language' },
    { label: tr('Welcome channel'), emoji: '👋', value: 'welcome' },
    { label: tr('Goodbye channel'), emoji: '🚪', value: 'goodbye' },
    { label: tr('Logs channel'), emoji: '📜', value: 'logs' },
    { label: tr('Level-up announcements channel'), emoji: '⭐', value: 'levels' },
    { label: tr('Suggestions channel'), emoji: '💡', value: 'suggestions' },
    { label: tr('Staff roles'), emoji: '🛠️', value: 'staff' },
    { label: tr('Auto-roles for new members'), emoji: '🎭', value: 'autoroles' },
  ]);
  const buttons = new ActionRowBuilder().addComponents(Object.entries(TOGGLES).map(([id, t]) =>
    new ButtonBuilder().setCustomId(`setup:toggle:${id}`).setLabel(t.label()).setStyle(t.get(cfg) ? ButtonStyle.Success : ButtonStyle.Secondary)));
  return { embeds: [embed], components: [new ActionRowBuilder().addComponents(menu), buttons] };
}

const backRow = () => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('setup:home').setLabel(tr('⬅ Back')).setStyle(ButtonStyle.Secondary));

function areaView(area, cfg) {
  const embed = makeEmbed({ color: Colors.brand, title: tr('🧀 Cheezivo — Setup') });
  const chanMenu = (id, ph) => new ActionRowBuilder().addComponents(
    new ChannelSelectMenuBuilder().setCustomId(`setup:set:${id}`).setPlaceholder(ph).setChannelTypes(TEXT).setMinValues(1).setMaxValues(1));
  const roleMenu = (id, ph, max) => new ActionRowBuilder().addComponents(
    new RoleSelectMenuBuilder().setCustomId(`setup:set:${id}`).setPlaceholder(ph).setMinValues(0).setMaxValues(max));
  switch (area) {
    case 'language': {
      embed.setDescription(tr('🌐 Choose the language of the bot for this server.'));
      const m = new StringSelectMenuBuilder().setCustomId('setup:set:language').setPlaceholder(tr('🌐 Choose a language'))
        .addOptions(SUPPORTED_LANGUAGES.map(l => ({ label: l.label.replace(/^\S+\s/, ''), emoji: l.label.split(' ')[0], value: l.code, default: l.code === cfg.language })));
      return { embeds: [embed], components: [new ActionRowBuilder().addComponents(m), backRow()] };
    }
    case 'welcome':     embed.setDescription(tr('👋 Pick the channel for welcome messages. Customize the message with `/welcome join`.'));  return { embeds: [embed], components: [chanMenu('welcome', tr('Select a channel...')), backRow()] };
    case 'goodbye':     embed.setDescription(tr('🚪 Pick the channel for goodbye messages.'));                                          return { embeds: [embed], components: [chanMenu('goodbye', tr('Select a channel...')), backRow()] };
    case 'logs':        embed.setDescription(tr('📜 Pick the channel where server logs are posted.'));                                  return { embeds: [embed], components: [chanMenu('logs', tr('Select a channel...')), backRow()] };
    case 'levels':      embed.setDescription(tr('⭐ Pick the channel for level-up announcements.'));                                    return { embeds: [embed], components: [chanMenu('levels', tr('Select a channel...')), backRow()] };
    case 'suggestions': embed.setDescription(tr('💡 Pick the channel where suggestions are posted.'));                                  return { embeds: [embed], components: [chanMenu('suggestions', tr('Select a channel...')), backRow()] };
    case 'staff':       embed.setDescription(tr('🛠️ Pick the roles that count as staff (they can use moderation and admin commands). Pick none to clear.')); return { embeds: [embed], components: [roleMenu('staff', tr('Select roles...'), 10), backRow()] };
    case 'autoroles':   embed.setDescription(tr('🎭 Pick the roles given to every new member. Pick none to clear.'));                       return { embeds: [embed], components: [roleMenu('autoroles', tr('Select roles...'), 10), backRow()] };
  }
  return homeView(cfg);
}

async function apply(key, i, cfg) {
  const id = i.values?.[0];
  switch (key) {
    case 'language':    cfg.language = id; setCachedLang(i.guildId, id); break;
    case 'welcome':     cfg.welcome.channelId = id; cfg.welcome.enabled = true; break;
    case 'goodbye':     cfg.goodbye.channelId = id; cfg.goodbye.enabled = true; break;
    case 'logs':        cfg.logs.channelId = id; cfg.logs.enabled = true; break;
    case 'levels':      cfg.levels.channelId = id; break;
    case 'suggestions': cfg.suggestions.channelId = id; cfg.suggestions.enabled = true; break;
    case 'staff':       cfg.adminRoles = [...i.values]; break;
    case 'autoroles':   cfg.welcome.autoroles = [...i.values]; break;
  }
  await cfg.save();
}

export default {
  data: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Open the interactive setup dashboard (menus & buttons)')
    .setDMPermission(false),

  async execute(interaction) {
    let cfg = await getGuild(interaction.guildId);
    const msg = await interaction.reply({ ...homeView(cfg), ephemeral: true, fetchReply: true });
    const collector = msg.createMessageComponentCollector({ time: 10 * 60_000, filter: i => i.user.id === interaction.user.id });
    collector.on('collect', async (i) => {
      try {
        cfg = await getGuild(interaction.guildId);
        await runInGuildLang(interaction.guildId, async () => {
          const id = i.customId;
          if (id === 'setup:home') return i.update(homeView(cfg));
          if (id === 'setup:area') return i.update(areaView(i.values[0], cfg));
          if (id.startsWith('setup:toggle:')) {
            const t = TOGGLES[id.split(':')[2]];
            if (t) { t.set(cfg, !t.get(cfg)); await cfg.save(); }
            return i.update(homeView(cfg));
          }
          if (id.startsWith('setup:set:')) {
            await apply(id.split(':')[2], i, cfg);
            return i.update(homeView(await getGuild(interaction.guildId)));
          }
        });
      } catch (e) {
        console.error('[Setup]', e);
        i.reply({ embeds: [err(tr('An internal error occurred.'))], ephemeral: true }).catch(() => {});
      }
    });
    collector.on('end', () => interaction.editReply({ components: [] }).catch(() => {}));
  },

  /** Language select attached to the "Thanks for adding Cheezivo" message. */
  async handleJoinLanguage(interaction) {
    const T = await tFor(interaction);
    if (!await hasPerm(interaction, 'ManageGuild')) {
      return interaction.reply({ embeds: [err(T('perm_staff_only'))], ephemeral: true });
    }
    const lang = interaction.values[0];
    const cfg = await getGuild(interaction.guildId);
    cfg.language = lang; await cfg.save(); setCachedLang(interaction.guildId, lang);
    return interaction.update(buildJoinMessage(interaction.client, lang, { changedTo: labelOf(lang) }));
  },
};
