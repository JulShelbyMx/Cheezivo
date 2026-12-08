// /tools — offline utilities: calc, convert, timestamp, time, uuid, password, random, countdown, firstmessage
import { SlashCommandBuilder } from 'discord.js';
import { makeEmbed, Colors, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';
import { randomInt, randomUUID } from 'node:crypto';

// ── safe calculator (recursive descent; no eval) ─────────────────────────────
export function calc(src) {
  const s = src.replace(/\s+/g, '').replace(/,/g, '.').replace(/×/g, '*').replace(/÷/g, '/');
  if (s.length > 200) throw new Error('too long');
  let i = 0, depth = 0;
  const FN = { sqrt: Math.sqrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil, sin: Math.sin, cos: Math.cos, tan: Math.tan, log: Math.log10, ln: Math.log };
  const CONST = { pi: Math.PI, e: Math.E };
  const peek = () => s[i];
  function num() {
    const m = /^\d+(\.\d+)?/.exec(s.slice(i)); if (!m) throw new Error('syntax'); i += m[0].length; return parseFloat(m[0]);
  }
  function primary() {
    if (peek() === '(') { if (++depth > 30) throw new Error('deep'); i++; const v = expr(); if (peek() !== ')') throw new Error('syntax'); i++; depth--; return v; }
    if (/[a-z]/i.test(peek() ?? '')) {
      const m = /^[a-z]+/i.exec(s.slice(i))[0].toLowerCase(); i += m.length;
      if (m in CONST) return CONST[m];
      if (m in FN && peek() === '(') { i++; const v = expr(); if (peek() !== ')') throw new Error('syntax'); i++; return FN[m](v); }
      throw new Error('unknown');
    }
    return num();
  }
  function unary() { if (peek() === '-') { i++; return -unary(); } if (peek() === '+') { i++; return unary(); } return pow(); }
  function pow() { const b = primary(); if (peek() === '^') { i++; return Math.pow(b, unary()); } return b; }
  function term() { let v = unary(); while (peek() === '*' || peek() === '/' || peek() === '%') { const o = s[i++]; const r = unary(); v = o === '*' ? v * r : o === '/' ? v / r : v % r; } return v; }
  function expr() { let v = term(); while (peek() === '+' || peek() === '-') { const o = s[i++]; const r = term(); v = o === '+' ? v + r : v - r; } return v; }
  const v = expr(); if (i < s.length) throw new Error('syntax');
  if (!Number.isFinite(v)) throw new Error('math');
  return v;
}

// ── unit conversion ──────────────────────────────────────────────────────────
const UNITS = {
  length: { m: 1, km: 1000, cm: 0.01, mm: 0.001, mi: 1609.344, ft: 0.3048, in: 0.0254, yd: 0.9144 },
  mass: { kg: 1, g: 0.001, mg: 1e-6, lb: 0.45359237, oz: 0.028349523125, t: 1000 },
  volume: { l: 1, ml: 0.001, gal: 3.785411784, cup: 0.2365882365, floz: 0.0295735295625 },
  data: { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1048576, gib: 1073741824 },
};
const TEMP = { c: 'C', f: 'F', k: 'K' };
export function convert(v, from, to) {
  from = from.toLowerCase(); to = to.toLowerCase();
  if (from in TEMP && to in TEMP) {
    const c = from === 'c' ? v : from === 'f' ? (v - 32) * 5 / 9 : v - 273.15;
    return to === 'c' ? c : to === 'f' ? c * 9 / 5 + 32 : c + 273.15;
  }
  for (const t of Object.values(UNITS)) if (from in t && to in t) return v * t[from] / t[to];
  throw new Error('units');
}
const ALL_UNITS = [...Object.values(UNITS).flatMap(Object.keys), 'c', 'f', 'k'];

const POOLS = { lower: 'abcdefghijklmnopqrstuvwxyz', upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', digits: '0123456789', sym: '!@#$%^&*()-_=+[]{}' };

export default {
  data: new SlashCommandBuilder().setName('tools').setDescription('Handy utilities: calc, convert, time, uuid, password…')
    .addSubcommand(s => s.setName('calc').setDescription('Calculator (+ - * / % ^ sqrt() pi …)').addStringOption(o => o.setName('expression').setDescription('e.g. 2*(3+4)^2').setRequired(true).setMaxLength(200)))
    .addSubcommand(s => s.setName('convert').setDescription('Convert units (length, mass, volume, data, temperature)')
      .addNumberOption(o => o.setName('value').setDescription('Value').setRequired(true))
      .addStringOption(o => o.setName('from').setDescription('From unit').setRequired(true).setAutocomplete(true))
      .addStringOption(o => o.setName('to').setDescription('To unit').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('timestamp').setDescription('Discord timestamp codes for a date')
      .addStringOption(o => o.setName('date').setDescription('YYYY-MM-DD HH:MM (UTC) — default: now')))
    .addSubcommand(s => s.setName('time').setDescription('Current time in a timezone').addStringOption(o => o.setName('timezone').setDescription('e.g. Europe/Paris').setRequired(true)))
    .addSubcommand(s => s.setName('countdown').setDescription('Time left until a date').addStringOption(o => o.setName('date').setDescription('YYYY-MM-DD HH:MM (UTC)').setRequired(true)))
    .addSubcommand(s => s.setName('uuid').setDescription('Generate a random UUID'))
    .addSubcommand(s => s.setName('password').setDescription('Generate a strong password (only you see it)')
      .addIntegerOption(o => o.setName('length').setDescription('8-64 (default 16)').setMinValue(8).setMaxValue(64))
      .addBooleanOption(o => o.setName('symbols').setDescription('Include symbols (default yes)')))
    .addSubcommand(s => s.setName('randommember').setDescription('Pick a random member')
      .addRoleOption(o => o.setName('role').setDescription('Only among this role')))
    .addSubcommand(s => s.setName('firstmessage').setDescription('Link to the first message of this channel')),
  async autocomplete(interaction) {
    const q = interaction.options.getFocused().toLowerCase();
    return interaction.respond(ALL_UNITS.filter(u => u.startsWith(q)).slice(0, 25).map(u => ({ name: u, value: u })));
  },
  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const eph = (e) => interaction.reply({ embeds: [e], ephemeral: true });
    if (sub === 'calc') {
      const x = interaction.options.getString('expression');
      try { const v = calc(x); return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, description: `\`${x}\`\n= **${+v.toPrecision(12)}**` })] }); }
      catch { return eph(err(tr('I could not compute that expression.'))); }
    }
    if (sub === 'convert') {
      const v = interaction.options.getNumber('value'), f = interaction.options.getString('from'), t = interaction.options.getString('to');
      try { return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, description: `**${v} ${f}** = **${+convert(v, f, t).toPrecision(10)} ${t}**` })] }); }
      catch { return eph(err(tr('These units cannot be converted into each other.'))); }
    }
    if (sub === 'timestamp' || sub === 'countdown') {
      const raw = interaction.options.getString('date');
      const d = raw ? new Date(raw.trim().replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? '' : 'Z')) : new Date();
      if (isNaN(d)) return eph(err(tr('Invalid date. Use `YYYY-MM-DD HH:MM` (UTC).')));
      const t = Math.floor(d / 1000);
      if (sub === 'countdown') return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('⏳ Countdown'), description: `<t:${t}:F>\n<t:${t}:R>` })] });
      return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: tr('🕒 Timestamps'),
        description: ['t', 'T', 'd', 'D', 'f', 'F', 'R'].map(k => `<t:${t}:${k}> → \`<t:${t}:${k}>\``).join('\n') })] });
    }
    if (sub === 'time') {
      const tz = interaction.options.getString('timezone');
      try { const s = new Intl.DateTimeFormat('en-GB', { timeZone: tz, dateStyle: 'full', timeStyle: 'medium' }).format(new Date());
        return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: `🌍 ${tz}`, description: s })] }); }
      catch { return eph(err(tr('Unknown timezone. Use names like `Europe/Paris`; see `/timezone-list`.'))); }
    }
    if (sub === 'uuid') return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, description: `\`${randomUUID()}\`` })], ephemeral: true });
    if (sub === 'password') {
      const len = interaction.options.getInteger('length') ?? 16;
      const pool = POOLS.lower + POOLS.upper + POOLS.digits + (interaction.options.getBoolean('symbols') === false ? '' : POOLS.sym);
      const pw = Array.from({ length: len }, () => pool[randomInt(pool.length)]).join('');
      return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🔐 Password'), description: `||\`${pw}\`||\n${tr('Only you can see this. Do not reuse it elsewhere if you shared the screen.')}` })], ephemeral: true });
    }
    if (sub === 'randommember') {
      if (!interaction.inGuild()) return eph(err(tr('This command only works in a server.')));
      await interaction.deferReply();
      await interaction.guild.members.fetch();
      const role = interaction.options.getRole('role');
      const pool = [...interaction.guild.members.cache.values()].filter(m => !m.user.bot && (!role || m.roles.cache.has(role.id)));
      if (!pool.length) return interaction.editReply({ embeds: [err(tr('Nobody matches.'))] });
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('🎲 The cheese gods chose <@{0}>!', pool[randomInt(pool.length)].id) })], allowedMentions: { parse: [] } });
    }
    // firstmessage
    if (!interaction.inGuild()) return eph(err(tr('This command only works in a server.')));
    const first = (await interaction.channel.messages.fetch({ after: '0', limit: 1 }).catch(() => null))?.first();
    if (!first) return eph(err(tr('I could not find the first message.')));
    return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, description: `[${tr('Jump to the first message')}](${first.url})` })], ephemeral: true });
  },
};
