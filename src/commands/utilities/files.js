// src/commands/utilities/files.js
// ─────────────────────────────────────────────────────────────────────────────
// /files — récupérer (ou supprimer) les fichiers de la VM depuis Discord.
// Les gros fichiers ne passent pas par Discord : la commande génère un lien de
// téléchargement direct, temporaire et privé (réponse visible par toi seul),
// servi en HTTPS par la VM elle-même. Voir src/handlers/fileServer.js.
// ─────────────────────────────────────────────────────────────────────────────

import {
  SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType,
} from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { humanBytes } from '../../handlers/storage.js';
import {
  ROOTS, filesEnabled, filesConfig, indexEntries, findEntry, createLink, activeLinks, revokeLinks, deleteEntry,
} from '../../handlers/fileServer.js';
import { queueSnapshot } from '../../handlers/youtubeDownloader.js';
import { isOwner } from '../../utils/permissions.js';
import { tFor, resolveMsg } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  // /files exposes and deletes the VM's files: bot owner only (also enforced centrally).
  return isOwner(interaction.user.id);
}

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));
const DATE_LOCALES = { EN: 'en-GB', FR: 'fr-FR', ES: 'es-ES', DE: 'de-DE', IT: 'it-IT', PT: 'pt-BR' };
const fmtDate = (ms, T, tz) => new Date(ms).toLocaleString(DATE_LOCALES[T.lang] ?? 'en-GB', { timeZone: tz, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtIn = (ms, T) => {
  const m = Math.max(0, Math.round((ms - Date.now()) / 60000));
  return m >= 120 ? T('files_hours', { n: Math.round(m / 60) }) : T('files_min', { n: m });
};
const ICON = { mp4: '🎬', mkv: '🎬', webm: '🎬', mov: '🎬', mp3: '🎵', m4a: '🎵', opus: '🎵', flac: '🎵', wav: '🎵', aac: '🎵', ogg: '🎵', jpg: '🖼️', jpeg: '🖼️', png: '🖼️', webp: '🖼️', srt: '💬', vtt: '💬' };
const iconOf = (e) => (e.type === 'dir' ? '📁' : (ICON[e.name.split('.').pop().toLowerCase()] ?? '📄'));


export default {
  data: new SlashCommandBuilder()
    .setName('files')
    .setDescription('Get or delete the files on the VM (direct download link) — owner only')

    .addSubcommand(s => s
      .setName('list')
      .setDescription('Show the available files')
      .addStringOption(o => o.setName('where').setDescription('Folder (default: everything)').addChoices(
        { name: '▶️ YouTube', value: 'youtube' },
        { name: '📥 Twitch VODs', value: 'download' },
        { name: '🔴 Recorded lives', value: 'record' }))
      .addStringOption(o => o.setName('search').setDescription('Word to look for in the name')))

    .addSubcommand(s => s
      .setName('get')
      .setDescription('Get a direct download link (private, temporary)')
      .addStringOption(o => o.setName('file').setDescription('File or folder (type to search)').setRequired(true).setAutocomplete(true))
      .addIntegerOption(o => o.setName('duration').setDescription('How long the link stays valid (default: 1 h)').addChoices(
        { name: '15 minutes', value: 15 }, { name: '1 hour', value: 60 }, { name: '6 hours', value: 360 }, { name: '24 hours', value: 1440 }))
      .addIntegerOption(o => o.setName('uses').setDescription('Number of complete downloads allowed (default: 3)').addChoices(
        { name: 'Only 1', value: 1 }, { name: '3', value: 3 }, { name: '10', value: 10 })))

    .addSubcommand(s => s
      .setName('delete')
      .setDescription('Delete a file or folder on the VM (with confirmation)')
      .addStringOption(o => o.setName('file').setDescription('File or folder to delete').setRequired(true).setAutocomplete(true)))

    .addSubcommand(s => s
      .setName('links')
      .setDescription('Show your download links that are still active'))

    .addSubcommand(s => s
      .setName('revoke')
      .setDescription('Cut ALL active download links (emergency button)')),

  // ─── Autocomplete: searches the VM's files ──────────────────────────────
  async autocomplete(interaction) {
    if (!interaction.guild || !await hasAdminAccess(interaction)) return interaction.respond([]);
    const T = await tFor(interaction);
    const q = interaction.options.getFocused().toLowerCase().trim();
    const out = indexEntries()
      .filter(e => !q || e.name.toLowerCase().includes(q) || e.rel.toLowerCase().includes(q))
      .slice(0, 25)
      .map(e => ({
        name: clip(`${iconOf(e)} ${e.rootLabel} · ${e.name} (${humanBytes(e.size)}${e.type === 'dir' ? `, ${T('files_dir_count', { n: e.count })}` : ''})`, 100),
        value: e.id,
      }));
    await interaction.respond(out);
  },

  async execute(interaction) {
    const T = await tFor(interaction);
    if (!await hasAdminAccess(interaction)) {
      return interaction.reply({ embeds: [err(T('perm_owner_only'))], ephemeral: true });
    }
    const cfg = await getGuild(interaction.guildId);
    const tz = cfg.timezone || 'UTC';
    // Always ephemeral: the link must only be visible to you
    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();

    // ── LIST ──────────────────────────────────────────────────────────────────
    if (sub === 'list') {
      const where = interaction.options.getString('where');
      const search = (interaction.options.getString('search') ?? '').toLowerCase().trim();
      const all = indexEntries({ fresh: true })
        .filter(e => !where || e.rootKey === where)
        .filter(e => !search || e.name.toLowerCase().includes(search) || e.rel.toLowerCase().includes(search));
      if (!all.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('files_none') })] });

      const lines = all.slice(0, 20).map(e =>
        `${iconOf(e)} \`${clip(e.rel, 70)}\` — ${humanBytes(e.size)}${e.type === 'dir' ? ` · ${T('files_dir_count', { n: e.count })}` : ''} · ${fmtDate(e.mtime, T, tz)}`);
      const filesOnly = all.filter(e => e.type === 'file');
      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.brand,
        title: T('files_list_title'),
        description: clip(lines.join('\n'), 3900) + (all.length > 20 ? T('files_more', { n: all.length - 20 }) : ''),
        fields: [{ name: T('files_total'), value: T('files_total_val', { n: filesOnly.length, size: humanBytes(filesOnly.reduce((s, f) => s + f.size, 0)) }), inline: true }],
        footer: T(filesEnabled() ? 'files_list_footer_on' : 'files_list_footer_off'),
      })] });
    }

    // ── GET ───────────────────────────────────────────────────────────────────
    if (sub === 'get') {
      if (!filesEnabled()) return interaction.editReply({ embeds: [err(T('files_setup_help'))] });
      const entry = findEntry(interaction.options.getString('file'));
      if (!entry) return interaction.editReply({ embeds: [err(T('files_get_notfound'))] });

      const minutes = interaction.options.getInteger('duration') ?? 60;
      const uses = interaction.options.getInteger('uses') ?? 3;
      const res = createLink(entry, { ttlMs: minutes * 60_000, maxUses: uses, userId: interaction.user.id, lang: T.lang });
      if (!res.ok) return interaction.editReply({ embeds: [err(resolveMsg(res.reason, T))] });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(res.url).setLabel(T(entry.type === 'dir' ? 'files_btn_dir' : 'files_btn_dl')));
      return interaction.editReply({
        embeds: [makeEmbed({
          color: Colors.success,
          title: `${iconOf(entry)} ${T('files_link_ready')}`,
          description: `**${clip(entry.name, 200)}**\n\n\`${res.url}\``,
          fields: [
            { name: T('files_f_size'), value: humanBytes(entry.size) + (entry.type === 'dir' ? ` (${T('files_dir_count', { n: entry.count })})` : ''), inline: true },
            { name: T('files_f_expires'), value: fmtIn(res.expiresAt, T), inline: true },
            { name: T('files_f_downloads'), value: `${res.link.maxUses}${entry.type === 'dir' ? T('files_total_suffix') : ''}`, inline: true },
          ],
          footer: T('files_link_footer'),
        })],
        components: [row],
      });
    }

    // ── LINKS ─────────────────────────────────────────────────────────────────
    if (sub === 'links') {
      const mine = activeLinks(interaction.user.id);
      if (!mine.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('files_links_none') })] });
      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.brand,
        title: T('files_links_title', { n: mine.length }),
        description: clip(mine.map(l => T('files_links_line', { rel: clip(l.rel, 60), left: fmtIn(l.expiresAt, T), uses: l.uses, max: l.maxUses, busy: !!l.streams })).join('\n'), 3900),
        footer: T('files_links_footer'),
      })] });
    }

    // ── REVOKE ────────────────────────────────────────────────────────────────
    if (sub === 'revoke') {
      const n = revokeLinks({});
      return interaction.editReply({ embeds: [ok(T('files_revoked', { n }))] });
    }

    // ── DELETE ────────────────────────────────────────────────────────────────
    if (sub === 'delete') {
      const entry = findEntry(interaction.options.getString('file'));
      if (!entry) return interaction.editReply({ embeds: [err(T('files_del_notfound'))] });
      if (entry.type === 'dir' && entry.rootKey === 'youtube' && queueSnapshot().running.length) {
        return interaction.editReply({ embeds: [err(T('files_del_yt_busy'))] });
      }

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('files_del_yes').setStyle(ButtonStyle.Danger).setLabel(T('files_del_yes')),
        new ButtonBuilder().setCustomId('files_del_no').setStyle(ButtonStyle.Secondary).setLabel(T('files_del_no')));
      const msg = await interaction.editReply({
        embeds: [makeEmbed({
          color: Colors.warn,
          title: T('files_del_title'),
          description: `${iconOf(entry)} **${clip(entry.name, 200)}**\n\`${entry.rel}\``,
          fields: [{ name: T('files_del_freed'), value: humanBytes(entry.size) + (entry.type === 'dir' ? ` · ${T('files_dir_count', { n: entry.count })}` : ''), inline: true }],
          footer: T('files_del_footer'),
        })],
        components: [row],
      });

      let click;
      try {
        click = await msg.awaitMessageComponent({
          componentType: ComponentType.Button, time: 30_000,
          filter: i => i.user.id === interaction.user.id && i.customId.startsWith('files_del_'),
        });
      } catch {
        return interaction.editReply({ embeds: [makeEmbed({ color: Colors.muted, description: T('files_del_timeout') })], components: [] });
      }
      if (click.customId === 'files_del_no') {
        return click.update({ embeds: [makeEmbed({ color: Colors.muted, description: T('files_del_cancelled') })], components: [] });
      }
      const res = deleteEntry(entry);
      return click.update({
        embeds: [res.ok ? ok(T('files_del_done', { name: clip(entry.name, 150), size: humanBytes(entry.size) })) : err(resolveMsg(res.reason, T))],
        components: [],
      });
    }
  },
};
