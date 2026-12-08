// src/commands/utilities/asus.js — /asus : état et gestion du stockage secondaire ASUS (propriétaire uniquement).
import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { tFor } from '../../utils/lang.js';
import { isOwner } from '../../utils/permissions.js';
import { humanBytes } from '../../handlers/storage.js';
import { asusEnabled, asusStatus, asusList, asusDelete, asusConfig } from '../../handlers/remoteStorage.js';

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

export default {
  data: new SlashCommandBuilder()
    .setName('asus')
    .setDescription('ASUS secondary storage server — owner only')
    .addSubcommand(s => s.setName('status').setDescription('Show the state and free space of the ASUS server'))
    .addSubcommand(s => s.setName('list').setDescription('List the files stored on ASUS')
      .addStringOption(o => o.setName('folder').setDescription('Folder (default: downloads)').setMaxLength(200)))
    .addSubcommand(s => s.setName('delete').setDescription('Delete a file or folder stored on ASUS (asks for confirmation)')
      .addStringOption(o => o.setName('path').setDescription('Path shown by /asus list, e.g. downloads/2026-12-01_tiktok_abc/video.mp4').setRequired(true).setMaxLength(300)))
    .addSubcommand(s => s.setName('tools').setDescription('Link to the web tools (PDF, images, ZIP, conversion...)')),

  async execute(interaction) {
    const T = await tFor(interaction);
    if (!isOwner(interaction.user.id)) return interaction.reply({ embeds: [err(T('as_owner_only'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    if (!asusEnabled()) return interaction.editReply({ embeds: [err(T('as_not_configured'))] });
    const sub = interaction.options.getSubcommand();
    const cfg = asusConfig();

    if (sub === 'tools') return interaction.editReply({ embeds: [cfg.webUrl ? ok(T('as_link', { url: cfg.webUrl })) : err(T('as_web_none'))] });

    if (sub === 'status') {
      const s = await asusStatus({ force: true });
      if (!s.up) return interaction.editReply({ embeds: [err(T('as_offline', { reason: s.reason ?? '?' }))] });
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.success, title: T('as_status_title'), description: T('as_online'), fields: [
        { name: T('as_free'), value: `${humanBytes(s.free)} / ${humanBytes(s.total)}`, inline: true }, { name: T('as_usable'), value: humanBytes(s.usable), inline: true }, { name: T('as_used'), value: humanBytes(s.used), inline: true },
        { name: T('as_jobs'), value: `${s.jobs.running} / ${s.jobs.queued}`, inline: true }, { name: T('as_tools'), value: `yt-dlp ${s.tools.ytdlp ? '✅' : '❌'}  ffmpeg ${s.tools.ffmpeg ? '✅' : '❌'}`, inline: true },
        ...(cfg.webUrl ? [{ name: T('as_web'), value: cfg.webUrl, inline: false }] : [])] })] });
    }

    if (sub === 'list') {
      const dir = (interaction.options.getString('folder') ?? 'downloads').replace(/^\/+|\/+$/g, '');
      let items; try { items = await asusList(dir); } catch (e) { return interaction.editReply({ embeds: [err(e.code === 'not_found' ? T('as_not_found') : T('as_error', { msg: e.message }))] }); }
      if (!items.length) return interaction.editReply({ embeds: [ok(T('as_list_empty'))] });
      items.sort((a, b) => (a.type === b.type ? b.mtime - a.mtime : a.type === 'dir' ? -1 : 1));
      const lines = items.slice(0, 25).map(i => `${i.type === 'dir' ? '📁' : '📄'} \`${clip(i.rel, 80)}\`${i.type === 'file' ? ` — ${humanBytes(i.size)}` : ''}`);
      if (items.length > 25) lines.push(T('dl_and_more', { n: items.length - 25 }));
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: T('as_list_title', { dir }), description: lines.join('\n') })] });
    }

    if (sub === 'delete') {
      const rel = interaction.options.getString('path').replace(/^\/+|\/+$/g, '');
      if (!rel || rel.split('/').some(s => s === '..' || s.startsWith('.'))) return interaction.editReply({ embeds: [err(T('as_protected'))] });
      const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''; let item;
      try { item = (await asusList(parent)).find(i => i.rel === rel); } catch { item = null; }
      if (!item) return interaction.editReply({ embeds: [err(T('as_not_found'))] });
      const id = interaction.id;
      const row = (d = false) => new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`asus_del_${id}`).setLabel(T('as_btn_delete')).setStyle(ButtonStyle.Danger).setDisabled(d), new ButtonBuilder().setCustomId(`asus_keep_${id}`).setLabel(T('as_btn_keep')).setStyle(ButtonStyle.Secondary).setDisabled(d));
      const msg = await interaction.editReply({ embeds: [makeEmbed({ color: Colors.warn, description: T('as_delete_confirm', { rel, size: item.type === 'dir' ? '📁' : humanBytes(item.size) }) })], components: [row()] });
      let click; try { click = await msg.awaitMessageComponent({ componentType: ComponentType.Button, time: 60_000, filter: i => i.user.id === interaction.user.id && i.customId.endsWith(String(id)) }); }
      catch { return interaction.editReply({ embeds: [ok(T('as_timeout'))], components: [] }).catch(() => {}); }
      if (click.customId.startsWith('asus_keep_')) return click.update({ embeds: [ok(T('as_kept'))], components: [] });
      try { const r = await asusDelete(rel, { recursive: item.type === 'dir' }); return click.update({ embeds: [ok(T('as_deleted', { rel, freed: humanBytes(r.freed ?? 0) }))], components: [] }); }
      catch (e) { return click.update({ embeds: [err(T('as_error', { msg: e.message }))], components: [] }); }
    }
  },
};
