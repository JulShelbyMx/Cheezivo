// src/commands/bot/help.js — dynamic, localized help.
// The command list is read from the loaded commands, so /help is always up to date.
import { SlashCommandBuilder, ActionRowBuilder, StringSelectMenuBuilder } from 'discord.js';
import { readFileSync } from 'node:fs';
import { makeEmbed, Colors } from '../../utils/index.js';
import { tFor } from '../../utils/lang.js';
import { SUPPORTED_LANGUAGES } from '../../locales/index.js';
import { isOwner, OWNER_ONLY, SAFE_GATED, COMMAND_PERMS } from '../../utils/permissions.js';

let VERSION = '?';
try { VERSION = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version; } catch { /* keep ? */ }

const CATEGORIES = ['overview', 'moderation', 'utilities', 'levels', 'setup', 'media', 'access', 'language'];

const CAT_OF = {
  moderation: ['ban', 'unban', 'kick', 'mute', 'unmute', 'warn', 'infractions', 'sanctions', 'temprole', 'stickyroles', 'clear', 'slowmode', 'role', 'nick', 'lock', 'unlock', 'softban', 'massrole', 'channel', 'emoji'],
  utilities:  ['avatar', 'banner', 'serverinfo', 'timezone-list', 'embed', 'say', 'react', 'reminder', 'rr', 'ping', 'botinfo', 'help', 'invite', 'userinfo', 'roleinfo', 'channelinfo', 'membercount', '8ball', 'coinflip', 'roll', 'choose', 'announce', 'pin', 'afk', 'rep', 'birthday', 'economy', 'tools', 'lookup', 'game'],
  levels:     ['rank', 'leaderboard', 'levels', 'adminxp', 'poll', 'suggest', 'ticket', 'giveaway'],
  setup:      ['setup', 'config', 'welcome', 'automod', 'antiraid', 'backup', 'clone', 'leave', 'verification', 'autoresponder', 'antialt'],
  media:      ['listen', 'youtube', 'alertes', 'files'],
  access:     ['server-safe'],
};

const key = name => `hd_${name.replaceAll('-', '_')}`;
const OPT_TYPES = { 1: 'sub', 2: 'group' };

function badge(T, name) {
  if (OWNER_ONLY.has(name)) return T('badge_owner');
  if (SAFE_GATED.has(name)) return T('badge_safe');
  if (COMMAND_PERMS[name]) return T('badge_staff', { perm: COMMAND_PERMS[name] });
  return T('badge_public');
}

const fmtOpt = o => (o.required ? `<${o.name}>` : `[${o.name}]`);

/** Usage lines generated from the real command definition. */
function usageLines(json) {
  const lines = [];
  const walk = (prefix, opts) => {
    const subs = opts.filter(o => OPT_TYPES[o.type]);
    if (!subs.length) { lines.push(`${prefix} ${opts.map(fmtOpt).join(' ')}`.trim()); return; }
    for (const s of subs) walk(`${prefix} ${s.name}`, s.options ?? []);
  };
  walk(`/${json.name}`, json.options ?? []);
  return lines;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function menuRow(T) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId('help_menu')
      .setPlaceholder(T('help_placeholder'))
      .addOptions(CATEGORIES.map(c => ({
        label: clip(T(`cat_${c}`), 100), value: c, description: clip(T(`catd_${c}`), 100),
      })))
  );
}

function footer(T) { return T('help_footer', { version: VERSION }); }

function commandLine(T, client, name, owner) {
  const c = client.commands.get(name);
  if (!c) return null;
  const json = c.data.toJSON();
  const locked = (OWNER_ONLY.has(name) || SAFE_GATED.has(name)) && !owner;
  const subs = (json.options ?? []).filter(o => OPT_TYPES[o.type]).map(o => o.name);
  const desc = T(key(name)) !== key(name) ? T(key(name)) : json.description;
  return `${locked ? '🔒 ' : ''}**/${name}** — ${desc}\n┗ ${badge(T, name)}${subs.length && !locked ? ` · \`${subs.slice(0, 8).join('` `')}\`${subs.length > 8 ? ' …' : ''}` : ''}`;
}

export function buildCategory(T, client, cat, owner, guildLang) {
  if (cat === 'overview') {
    return makeEmbed({
      color: Colors.brand, title: T('help_title'),
      description: T('help_intro', { version: VERSION, count: client.commands.size }),
      fields: CATEGORIES.slice(1).map(c => ({
        name: T(`cat_${c}`),
        value: (CAT_OF[c] ? CAT_OF[c].filter(n => client.commands.has(n)).map(n => `\`/${n}\``).join(' ') : T(`catd_${c}`)),
        inline: true,
      })),
      footer: footer(T),
    });
  }
  if (cat === 'access') {
    return makeEmbed({ color: Colors.brand, title: T('cat_access'), description: T('access_text'), footer: footer(T) });
  }
  if (cat === 'language') {
    const cur = SUPPORTED_LANGUAGES.find(l => l.code === guildLang)?.label ?? guildLang;
    return makeEmbed({ color: Colors.brand, title: T('cat_language'), description: T('language_text', { current: cur }), footer: footer(T) });
  }
  const names = (CAT_OF[cat] ?? []).filter(n => client.commands.has(n));
  const lines = names.map(n => commandLine(T, client, n, owner)).filter(Boolean);
  let description = lines.join('\n\n');
  if (cat === 'media' && !owner) description = `${T('help_locked')}\n\n${description}`;
  return makeEmbed({ color: Colors.brand, title: T(`cat_${cat}`), description: clip(description, 4000), footer: footer(T) });
}

function buildDetail(T, client, name, owner) {
  const c = client.commands.get(name);
  if (!c) return null;
  const json = c.data.toJSON();
  const locked = (OWNER_ONLY.has(name) || SAFE_GATED.has(name)) && !owner;
  const desc = T(key(name)) !== key(name) ? T(key(name)) : json.description;
  const fields = [{ name: T('help_access'), value: badge(T, name) }];
  if (locked) {
    fields.push({ name: T('help_locked_title'), value: T('help_locked') });
  } else {
    fields.push({ name: T('help_usage'), value: clip('```\n' + usageLines(json).slice(0, 14).join('\n') + '\n```', 1020) });
    const subs = (json.options ?? []).filter(o => OPT_TYPES[o.type]);
    if (subs.length) {
      fields.push({ name: T('help_subcommands'), value: clip(subs.map(s => `• \`${s.name}\` — ${s.description}`).join('\n'), 1020) });
    }
  }
  return makeEmbed({ color: Colors.brand, title: `/${name}`, description: desc, fields, footer: footer(T) });
}

export default {
  data: new SlashCommandBuilder()
    .setName('help')
    .setDescription('Show all Cheezivo commands, or details about one command')
    .addStringOption(o => o.setName('command').setDescription('Command to get details about').setAutocomplete(true)),

  async execute(interaction) {
    const T = await tFor(interaction);
    const owner = isOwner(interaction.user.id);
    const name = interaction.options.getString('command')?.replace(/^\//, '').trim().toLowerCase();
    if (name) {
      const embed = buildDetail(T, interaction.client, name, owner);
      if (!embed) return interaction.reply({ content: T('help_not_found', { name }), ephemeral: true });
      return interaction.reply({ embeds: [embed], components: [menuRow(T)] });
    }
    return interaction.reply({ embeds: [buildCategory(T, interaction.client, 'overview', owner, T.lang)], components: [menuRow(T)] });
  },

  async autocomplete(interaction) {
    const q = interaction.options.getFocused().toLowerCase().replace(/^\//, '');
    const owner = isOwner(interaction.user.id);
    const names = [...interaction.client.commands.keys()]
      .filter(n => (owner || !OWNER_ONLY.has(n)) && n.includes(q)).sort().slice(0, 25);
    await interaction.respond(names.map(n => ({ name: `/${n}`, value: n })));
  },

  async handleSelect(interaction) {
    const T = await tFor(interaction);
    const cat = CATEGORIES.includes(interaction.values[0]) ? interaction.values[0] : 'overview';
    await interaction.update({
      embeds: [buildCategory(T, interaction.client, cat, isOwner(interaction.user.id), T.lang)],
      components: [menuRow(T)],
    });
  },
};
