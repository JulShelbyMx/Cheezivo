// /lookup — free, key-less public APIs (weather, wikipedia, define, github, qr). Cooldown + timeout + cache.
import { SlashCommandBuilder } from 'discord.js';
import { makeEmbed, Colors, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const CD = new Map(), CACHE = new Map();
const TTL = 10 * 60e3, UA = 'Cheezivo-DiscordBot/1.6 (+https://discord.com)';

async function getJson(url) {
  const hit = CACHE.get(url);
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const r = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const v = await r.json();
  if (CACHE.size > 200) CACHE.clear();
  CACHE.set(url, { t: Date.now(), v });
  return v;
}
const WMO = { 0: '☀️ Clear', 1: '🌤️ Mostly clear', 2: '⛅ Partly cloudy', 3: '☁️ Overcast', 45: '🌫️ Fog', 48: '🌫️ Fog', 51: '🌦️ Drizzle', 53: '🌦️ Drizzle', 55: '🌦️ Drizzle', 61: '🌧️ Rain', 63: '🌧️ Rain', 65: '🌧️ Heavy rain', 71: '🌨️ Snow', 73: '🌨️ Snow', 75: '❄️ Heavy snow', 80: '🌧️ Showers', 81: '🌧️ Showers', 82: '⛈️ Violent showers', 95: '⛈️ Thunderstorm', 96: '⛈️ Thunderstorm', 99: '⛈️ Thunderstorm' };

export default {
  data: new SlashCommandBuilder().setName('lookup').setDescription('Look things up: weather, wikipedia, dictionary, GitHub, QR code')
    .addSubcommand(s => s.setName('weather').setDescription('Current weather and 3-day forecast').addStringOption(o => o.setName('city').setDescription('City').setRequired(true).setMaxLength(80)))
    .addSubcommand(s => s.setName('wikipedia').setDescription('Wikipedia summary').addStringOption(o => o.setName('query').setDescription('Topic').setRequired(true).setMaxLength(100))
      .addStringOption(o => o.setName('language').setDescription('Wikipedia language (default: en)').addChoices({ name: 'English', value: 'en' }, { name: 'Français', value: 'fr' }, { name: 'Español', value: 'es' }, { name: 'Deutsch', value: 'de' }, { name: 'Italiano', value: 'it' }, { name: 'Português', value: 'pt' })))
    .addSubcommand(s => s.setName('define').setDescription('English dictionary definition').addStringOption(o => o.setName('word').setDescription('Word').setRequired(true).setMaxLength(40)))
    .addSubcommand(s => s.setName('github').setDescription('GitHub user or repository').addStringOption(o => o.setName('name').setDescription('user or user/repo').setRequired(true).setMaxLength(100)))
    .addSubcommand(s => s.setName('qr').setDescription('Make a QR code').addStringOption(o => o.setName('text').setDescription('Text or link').setRequired(true).setMaxLength(500))),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), uid = interaction.user.id;
    if (Date.now() - (CD.get(uid) ?? 0) < 4000) return interaction.reply({ embeds: [err(tr('Slow down a little!'))], ephemeral: true });
    CD.set(uid, Date.now());
    if (sub === 'qr') {
      const t = interaction.options.getString('text');
      return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('QR code'), image: `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(t)}` })] });
    }
    await interaction.deferReply();
    const fail = (m) => interaction.editReply({ embeds: [err(m)] });
    const enc = encodeURIComponent;
    try {
      if (sub === 'weather') {
        const g = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${enc(interaction.options.getString('city'))}&count=1`);
        const p = g?.results?.[0]; if (!p) return fail(tr('City not found.'));
        const w = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}&current=temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min,weather_code&timezone=auto&forecast_days=3`);
        const c = w.current, d = w.daily;
        return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: `🌤️ ${p.name}${p.country ? `, ${p.country}` : ''}`,
          description: `${WMO[c.weather_code] ?? '🌡️'} — **${c.temperature_2m}°C** (${tr('feels like')} ${c.apparent_temperature}°C)\n💧 ${c.relative_humidity_2m}%  ·  💨 ${c.wind_speed_10m} km/h`,
          fields: d.time.map((day, i) => ({ name: day, value: `${WMO[d.weather_code[i]] ?? ''}\n${d.temperature_2m_min[i]}° / ${d.temperature_2m_max[i]}°`, inline: true })),
          footer: 'Open-Meteo.com' })] });
      }
      if (sub === 'wikipedia') {
        const lang = interaction.options.getString('language') ?? 'en';
        const s = await getJson(`https://${lang}.wikipedia.org/w/rest.php/v1/search/title?q=${enc(interaction.options.getString('query'))}&limit=1`);
        const page = s?.pages?.[0]; if (!page) return fail(tr('No article found.'));
        const sm = await getJson(`https://${lang}.wikipedia.org/api/rest_v1/page/summary/${enc(page.key)}`);
        if (!sm) return fail(tr('No article found.'));
        return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: sm.title, url: sm.content_urls?.desktop?.page, description: (sm.extract ?? '').slice(0, 1500), thumbnail: sm.thumbnail?.source, footer: 'Wikipedia' })] });
      }
      if (sub === 'define') {
        const j = await getJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${enc(interaction.options.getString('word').toLowerCase())}`);
        const e = Array.isArray(j) ? j[0] : null; if (!e) return fail(tr('Word not found.'));
        return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: `📖 ${e.word}${e.phonetic ? ` ${e.phonetic}` : ''}`,
          fields: e.meanings.slice(0, 3).map(m => ({ name: m.partOfSpeech, value: m.definitions.slice(0, 2).map((d, i) => `${i + 1}. ${d.definition}`).join('\n').slice(0, 1000) })) })] });
      }
      if (sub === 'github') {
        const n = interaction.options.getString('name').trim();
        if (!/^[\w.-]+(\/[\w.-]+)?$/.test(n)) return fail(tr('Use `user` or `user/repo`.'));
        const j = await getJson(`https://api.github.com/${n.includes('/') ? 'repos' : 'users'}/${n}`);
        if (!j) return fail(tr('Not found on GitHub.'));
        return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: j.full_name ?? j.login, url: j.html_url, description: (j.description ?? j.bio ?? '').slice(0, 500), thumbnail: j.owner?.avatar_url ?? j.avatar_url,
          fields: n.includes('/') ? [{ name: '⭐ Stars', value: String(j.stargazers_count), inline: true }, { name: '🍴 Forks', value: String(j.forks_count), inline: true }, { name: tr('Language'), value: j.language ?? '—', inline: true }]
            : [{ name: 'Repos', value: String(j.public_repos), inline: true }, { name: 'Followers', value: String(j.followers), inline: true }] })] });
      }
    } catch { return fail(tr('The external service did not answer. Try again later.')); }
  },
};
