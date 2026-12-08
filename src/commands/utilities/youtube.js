// src/commands/utilities/youtube.js
// ─────────────────────────────────────────────────────────────────────────────
// /youtube — download ALREADY-published YouTube content (no live recording).
// Same philosophy as /twitch download: the work runs in the background and progress
// is shown in an editable channel message (the interaction token expires after 15 min).
// All user-facing text lives in src/locales/youtube.js (keys prefixed yt_).
// ─────────────────────────────────────────────────────────────────────────────

import { SlashCommandBuilder } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import {
  LOCAL_ENABLED, YOUTUBE_DIR, humanBytes, listYoutubeFiles, findExistingYoutube, downloadBudgetBytes,
} from '../../handlers/storage.js';
import { freeSlots } from '../../handlers/governor.js';
import {
  parseYoutubeUrl, planDownload, probeUrl, refuseReason, estimateBytes, limits,
  enqueueYoutube, cancelJobs, queueSnapshot, isAlreadyQueued,
  DEFAULT_QUALITY, resolveMsg,
} from '../../handlers/youtubeDownloader.js';
import { isOwner } from '../../utils/permissions.js';
import { tFor } from '../../utils/lang.js';


async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageGuild')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

// ─── Display helpers ──────────────────────────────────────────

const clip = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

function fmtDuration(sec) {
  if (!sec || sec < 0) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

const DATE_LOCALES = { EN: 'en-GB', FR: 'fr-FR', ES: 'es-ES', DE: 'de-DE', IT: 'it-IT', PT: 'pt-BR' };
function fmtDate(yyyymmdd, T) {
  if (!yyyymmdd || yyyymmdd.length !== 8) return '—';
  const d = new Date(Date.UTC(+yyyymmdd.slice(0, 4), +yyyymmdd.slice(4, 6) - 1, +yyyymmdd.slice(6, 8)));
  return d.toLocaleDateString(DATE_LOCALES[T.lang] ?? 'en-GB', { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' });
}

function bar(pct, width = 16) {
  const filled = Math.max(0, Math.min(width, Math.round((pct / 100) * width)));
  return `${'█'.repeat(filled)}${'░'.repeat(width - filled)}`;
}

const levelName = (T, lvl) => T(`yt_level_${lvl}`);
const modeLabel = (T, mode) => T(`yt_mode_${mode}`);

function formatLabel(plan, T) {
  const ext = plan.ext.toUpperCase();
  if (plan.mode === 'video') return `${ext} · ${plan.quality === 'best' ? T('yt_q_max') : T('yt_q_p', { q: plan.quality })}`;
  if (plan.mode === 'audio') return `${ext} ${T('yt_best_audio')}`;
  return `${ext} ${T('yt_best_res')}`;
}

function filesList(files, T, max = 8) {
  if (!files.length) return '—';
  const lines = files.slice(0, max).map(f => `• \`${clip(f.rel ?? f.name, 70)}\` — ${humanBytes(f.size)}`);
  if (files.length > max) lines.push(T('yt_and_more', { n: files.length - max }));
  return clip(lines.join('\n'), 1020);
}

/**
 * Progress message in the channel: a single message edited as the job goes on
 * (at most every 8 s, to stay well under Discord's API limits).
 */
function makeStatusMessage(channel) {
  let msg = null;
  let lastEdit = 0;
  let pending = null;
  let sending = null;

  const push = async (embed, force = false) => {
    if (!channel) return;
    if (!msg) {
      if (!sending) sending = channel.send({ embeds: [embed] }).then(m => { msg = m; lastEdit = Date.now(); }).catch(() => {});
      await sending;
      return;
    }
    if (!force && Date.now() - lastEdit < 8000) { pending = embed; return; }
    pending = null;
    lastEdit = Date.now();
    try { await msg.edit({ embeds: [embed] }); } catch { /* message deleted: nothing to do */ }
  };

  return {
    update: (embed) => push(embed, false),
    final: async (embed) => {
      if (sending) await sending;
      if (msg) { try { await msg.edit({ embeds: [embed] }); return; } catch { /* fall back to a new message below */ } }
      try { await channel?.send({ embeds: [embed] }); } catch { /* nothing to do */ }
    },
  };
}

function runningEmbed({ jobId, info, plan, folder, state, T }) {
  const lines = [];
  const title = plan.scope === 'single' ? info.title : `📚 ${info.title}`;
  lines.push(`**${clip(title, 200)}**`);
  lines.push(`${modeLabel(T, plan.mode)} · ${formatLabel(plan, T)}`);

  if (state.item) {
    const p = state.progress;
    const head = state.total > 1 ? T('yt_video_n', { i: state.index, n: state.total }) : '';
    lines.push(`${head}${clip(state.item.title ?? state.item.id, 120)}`);
    if (p?.percent != null) {
      lines.push(`\`${bar(p.percent)}\` **${p.percent.toFixed(0)}%**${p.speed ? ` · ${p.speed}` : ''}${p.eta ? ` · ${T('yt_eta', { eta: p.eta })}` : ''}`);
    } else {
      lines.push(T('yt_preparing'));
    }
  }
  if (state.total > 1) {
    lines.push(`✅ ${state.ok} · ⏭️ ${state.skipped} · ❌ ${state.failed}`);
  }
  return makeEmbed({
    color: Colors.brand,
    title: T('yt_running_title', { id: jobId }),
    description: lines.join('\n'),
    footer: folder ? T('yt_folder', { folder }) : T('yt_cancellable'),
  });
}

function finalEmbed({ jobId, plan, info, result, T }) {
  const fields = [];
  const hasFiles = result.files.length > 0;

  if (hasFiles) {
    fields.push({ name: T('yt_files_field', { n: result.files.length }), value: filesList(result.files, T) });
    fields.push({ name: T('yt_size'), value: humanBytes(result.totalSize), inline: true });
  }
  if (result.scope === 'playlist') {
    fields.push({ name: T('yt_summary'), value: T('yt_summary_val', { ok: result.okCount, skipped: result.skipped, failed: result.failed, total: result.total }), inline: true });
  }

  const problems = result.items.filter(i => i.status === 'failed' || i.status === 'nospace' || (i.status === 'skipped' && i.reason));
  if (problems.length) {
    fields.push({
      name: T('yt_details'),
      value: clip(problems.slice(0, 6).map(i => `• ${clip(i.title ?? i.id, 50)} : ${clip(resolveMsg(i.reason ?? '?', T), 140)}`).join('\n'), 1020),
    });
  }
  if (result.reason && (!hasFiles || result.scope === 'playlist')) {
    fields.push({ name: T('yt_info'), value: clip(resolveMsg(result.reason, T), 1000) });
  }

  const where = result.folder ? `vods/youtube/${result.folder}/` : 'vods/youtube/';
  if (result.cancelled) {
    return makeEmbed({ color: Colors.warn, title: T('yt_cancelled_title', { id: jobId }), description: hasFiles ? T('yt_cancelled_kept') : T('yt_cancelled_none'), fields });
  }
  if (!result.ok) {
    return makeEmbed({ color: Colors.error, title: T('yt_failed_title', { id: jobId }), description: clip(resolveMsg(result.reason ?? T('yt_no_file'), T), 1500), fields: fields.filter(f => f.name !== T('yt_info')) });
  }
  return makeEmbed({
    color: result.failed ? Colors.warn : Colors.success,
    title: T(plan.scope === 'single' ? 'yt_done_title' : 'yt_done_playlist_title', { id: jobId }),
    description: plan.scope === 'single' ? `**${clip(info.title, 200)}**` : `**${clip(info.title, 200)}**`,
    fields,
    footer: T('yt_done_footer', { where }),
  });
}

// ─── Command definition (builder text is global → English; replies are localized) ──

const TYPE_CHOICES = [
  { name: '🔎 Automatic (detect by itself)', value: 'auto' },
  { name: '🎬 Video', value: 'video' },
  { name: '📱 Short', value: 'short' },
  { name: '🔴 Ended live (replay)', value: 'live' },
  { name: '📚 Playlist / whole channel', value: 'playlist' },
  { name: '🖼️ Thumbnail only', value: 'thumbnail' },
];
const FORMAT_CHOICES = [
  { name: 'MP4 — video, plays everywhere (default)', value: 'mp4' },
  { name: 'MKV — video, any codec', value: 'mkv' },
  { name: 'WEBM — video VP9/Opus', value: 'webm' },
  { name: 'MP3 — audio', value: 'mp3' },
  { name: 'M4A — AAC audio (no re-encode vs YouTube)', value: 'm4a' },
  { name: 'OPUS — audio', value: 'opus' },
  { name: 'FLAC — lossless audio (big)', value: 'flac' },
  { name: 'WAV — raw audio (very big)', value: 'wav' },
  { name: 'AAC — audio', value: 'aac' },
  { name: 'JPG — thumbnail', value: 'jpg' },
  { name: 'PNG — thumbnail', value: 'png' },
  { name: 'WEBP — thumbnail', value: 'webp' },
];
const QUALITY_CHOICES = [
  { name: 'Max (4K/8K if available)', value: 'best' },
  { name: '2160p (4K)', value: '2160' },
  { name: '1440p (2K)', value: '1440' },
  { name: '1080p (default)', value: '1080' },
  { name: '720p', value: '720' },
  { name: '480p', value: '480' },
  { name: '360p', value: '360' },
  { name: '240p', value: '240' },
];

export default {
  data: new SlashCommandBuilder()
    .setName('youtube')
    .setDescription('Download YouTube content (video, short, ended live, playlist, thumbnail…)')

    .addSubcommand(s => s
      .setName('download')
      .setDescription('Download already-published YouTube content (no live recording)')
      .addStringOption(o => o.setName('url').setDescription('YouTube link: video, short, ended live, playlist or channel').setRequired(true))
      .addStringOption(o => o.setName('type').setDescription('Content type (default: auto-detect)').addChoices(...TYPE_CHOICES))
      .addStringOption(o => o.setName('format').setDescription('Output format (default: mp4)').addChoices(...FORMAT_CHOICES))
      .addStringOption(o => o.setName('quality').setDescription('Maximum video quality (default: 1080p)').addChoices(...QUALITY_CHOICES))
      .addBooleanOption(o => o.setName('subtitles').setDescription('Also save subtitles as .srt next to the video (default: no)'))
      .addIntegerOption(o => o.setName('limit').setDescription('Playlist/channel: max number of videos to take (default: all, 10 for a channel)').setMinValue(1).setMaxValue(200))
      .addIntegerOption(o => o.setName('start').setDescription('Playlist/channel: start at video number (default: 1)').setMinValue(1).setMaxValue(5000)))

    .addSubcommand(s => s
      .setName('info')
      .setDescription('Inspect a YouTube link (duration, qualities, estimated size) without downloading')
      .addStringOption(o => o.setName('url').setDescription('YouTube link').setRequired(true))
      .addStringOption(o => o.setName('type').setDescription('Content type (default: auto-detect)').addChoices(...TYPE_CHOICES))
      .addStringOption(o => o.setName('format').setDescription('Target format, for the size estimate (default: mp4)').addChoices(...FORMAT_CHOICES))
      .addStringOption(o => o.setName('quality').setDescription('Target quality, for the size estimate (default: 1080p)').addChoices(...QUALITY_CHOICES)))

    .addSubcommand(s => s
      .setName('queue')
      .setDescription('Show the running download and the queue'))

    .addSubcommand(s => s
      .setName('cancel')
      .setDescription('Cancel a download (or all of them)')
      .addIntegerOption(o => o.setName('job').setDescription('Job number (see /youtube queue). Empty = cancel everything').setMinValue(1)))

    .addSubcommand(s => s
      .setName('list')
      .setDescription('Show the latest files downloaded into the youtube/ folder')),

  async execute(interaction) {
    const T = await tFor(interaction);
    if (!await hasAdminAccess(interaction)) {
      return interaction.reply({ embeds: [err(T('perm_staff_only'))], ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();

    // ── DOWNLOAD ──────────────────────────────────────────────────────────────
    if (sub === 'download') {
      if (!LOCAL_ENABLED) return interaction.editReply({ embeds: [err(T('yt_storage_error'))] });

      const o = interaction.options;
      const parsed = parseYoutubeUrl(o.getString('url'));
      const plan = planDownload({
        parsed,
        type: o.getString('type') ?? 'auto',
        format: o.getString('format'),
        quality: o.getString('quality'),
      });
      if (!plan.ok) return interaction.editReply({ embeds: [err(resolveMsg(plan.reason, T))] });

      const subtitles = o.getBoolean('subtitles') ?? false;
      const limit = o.getInteger('limit');
      const start = o.getInteger('start') ?? 1;
      const effLimit = limit ?? (plan.sourceKind === 'channel' ? 10 : null);

      if (isAlreadyQueued(plan)) {
        return interaction.editReply({ embeds: [err(T('yt_already_queued'))] });
      }

      await interaction.editReply({ embeds: [makeEmbed({ color: Colors.warn, description: T('yt_analyzing') })] });
      const probe = await probeUrl(plan, { limit: effLimit, start });
      if (!probe.ok) return interaction.editReply({ embeds: [err(resolveMsg(probe.reason, T))] });
      const info = probe.info;

      // Checks specific to a single video
      const notes = [];
      if (plan.scope === 'single') {
        const refuse = refuseReason(info, plan);
        if (refuse) return interaction.editReply({ embeds: [err(resolveMsg(refuse, T))] });
        const dup = findExistingYoutube(info.id, plan.ext, plan.tag);
        if (dup) {
          return interaction.editReply({ embeds: [err(T('yt_already_downloaded', { rel: dup.rel, size: humanBytes(dup.size) }))] });
        }
        if (plan.type === 'live' && info.liveStatus === 'not_live') notes.push(T('yt_note_not_live'));
        if (plan.type === 'short' && info.duration > 185) notes.push(T('yt_note_not_short'));
      } else if (info.totalCount && info.totalCount > info.entries.length + (start - 1)) {
        notes.push(T('yt_note_playlist_cut', { total: info.totalCount, taken: info.entries.length, limit: effLimit ?? limits().playlistMaxItems }));
      }

      const waiting = freeSlots() === 0;
      const gov = queueSnapshot().gov;
      const channel = interaction.channel;
      const status = makeStatusMessage(channel);
      const state = { item: null, index: 0, total: plan.scope === 'single' ? 1 : info.entries.length, ok: 0, skipped: 0, failed: 0, progress: null };
      let jobIdRef = null;

      const { job, done } = enqueueYoutube({
        plan, info, userId: interaction.user.id, subtitles, limit: effLimit, start,
        cb: {
          onStart: ({ folder }) => {
            state.folder = folder;
            const first = plan.scope === 'single' ? { id: info.id, title: info.title } : info.entries[0];
            state.item = first; state.index = 1;
            status.update(runningEmbed({ jobId: jobIdRef, info, plan, folder, state, T }));
          },
          onProgress: (p) => {
            state.progress = p; state.index = p.index; state.total = p.total; state.item = { id: '', title: p.title };
            status.update(runningEmbed({ jobId: jobIdRef, info, plan, folder: state.folder, state, T }));
          },
          onItemDone: ({ index, total, result }) => {
            if (result.status === 'ok') state.ok++; else if (result.status === 'skipped') state.skipped++; else state.failed++;
            state.progress = null; state.index = Math.min(index + 1, total);
            state.item = null;
            status.update(runningEmbed({ jobId: jobIdRef, info, plan, folder: state.folder, state, T }));
          },
        },
      });
      jobIdRef = job.id;

      done.then(result => status.final(finalEmbed({ jobId: job.id, plan, info, result, T })))
        .catch(e => channel?.send({ embeds: [err(T('yt_unexpected_dl', { msg: e.message }))] }).catch(() => {}));

      const fields = [
        { name: T('yt_content'), value: plan.scope === 'single' ? modeLabel(T, plan.mode) : `${modeLabel(T, plan.mode)} · ${T('yt_n_videos', { n: info.entries.length })}`, inline: true },
        { name: T('yt_format'), value: formatLabel(plan, T), inline: true },
      ];
      if (plan.scope === 'single') {
        fields.push({ name: T('yt_duration'), value: fmtDuration(info.duration), inline: true });
        const est = estimateBytes(info, plan);
        if (est > 0) fields.push({ name: T('yt_est_size'), value: `~${humanBytes(est)}`, inline: true });
      }
      if (subtitles && plan.mode === 'video') fields.push({ name: T('yt_subtitles'), value: `.srt (${limits().subLangs})`, inline: true });
      if (notes.length) fields.push({ name: '​', value: notes.join('\n') });

      return interaction.editReply({
        embeds: [makeEmbed({
          color: Colors.brand,
          title: T(waiting ? 'yt_waiting_title' : 'yt_started_title', { id: job.id }),
          description: `**${clip(info.title, 200)}**${info.channel ? `\n${T('yt_by', { channel: info.channel })}` : ''}`
            + (waiting ? `\n${T('yt_slots_busy', { level: levelName(T, job.level) })}` : '')
            + (gov.recording > 0 ? `\n${T('yt_record_priority', { n: gov.recording })}` : ''),
          thumbnail: info.thumbnail ?? undefined,
          fields,
          footer: T('yt_started_footer'),
        })],
      });
    }

    // ── INFO ──────────────────────────────────────────────────────────────────
    if (sub === 'info') {
      const o = interaction.options;
      const plan = planDownload({
        parsed: parseYoutubeUrl(o.getString('url')),
        type: o.getString('type') ?? 'auto',
        format: o.getString('format'),
        quality: o.getString('quality'),
      });
      if (!plan.ok) return interaction.editReply({ embeds: [err(resolveMsg(plan.reason, T))] });

      await interaction.editReply({ embeds: [makeEmbed({ color: Colors.warn, description: T('yt_analyzing') })] });
      const probe = await probeUrl(plan, { limit: plan.sourceKind === 'channel' ? 10 : null });
      if (!probe.ok) return interaction.editReply({ embeds: [err(resolveMsg(probe.reason, T))] });
      const info = probe.info;

      if (info.kind === 'single') {
        const est = estimateBytes(info, plan);
        const refuse = refuseReason(info, plan);
        const fields = [
          { name: T('yt_channel'), value: info.channel, inline: true },
          { name: T('yt_duration'), value: fmtDuration(info.duration), inline: true },
          { name: T('yt_published'), value: fmtDate(info.uploadDate, T), inline: true },
          { name: T('yt_status'), value: T(`yt_status_${info.liveStatus}`) === `yt_status_${info.liveStatus}` ? info.liveStatus : T(`yt_status_${info.liveStatus}`), inline: true },
          { name: T('yt_qualities'), value: info.heights.length ? info.heights.map(h => `${h}p`).slice(0, 10).join(' · ') : T('yt_audio_only'), inline: true },
          { name: T('yt_estimate', { fmt: formatLabel(plan, T) }), value: est > 0 ? `~${humanBytes(est)}` : T('yt_unknown'), inline: true },
          { name: T('yt_free_space'), value: humanBytes(downloadBudgetBytes()), inline: true },
        ];
        if (refuse) fields.push({ name: T('yt_cannot_download'), value: clip(resolveMsg(refuse, T), 1000) });
        return interaction.editReply({ embeds: [makeEmbed({ color: refuse ? Colors.warn : Colors.info, title: clip(info.title, 250), thumbnail: info.thumbnail ?? undefined, fields })] });
      }

      const shown = info.entries.slice(0, 10).map((e, i) => `\`${String(info.start + i).padStart(2, ' ')}.\` ${clip(e.title, 70)}${e.duration ? ` (${fmtDuration(e.duration)})` : ''}`);
      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.info,
        title: `📚 ${clip(info.title, 240)}`,
        description: shown.join('\n') + (info.entries.length > 10 ? `\n${T('yt_and_more', { n: info.entries.length - 10 })}` : ''),
        fields: [
          { name: T('yt_kept_videos'), value: `${info.entries.length}${info.totalCount ? ` / ${info.totalCount}` : ''}`, inline: true },
          { name: T('yt_free_space'), value: humanBytes(downloadBudgetBytes()), inline: true },
        ],
        footer: T('yt_total_unknown'),
      })] });
    }

    // ── QUEUE ─────────────────────────────────────────────────────────────────
    if (sub === 'queue') {
      const snap = queueSnapshot();
      const g = snap.gov;
      const fields = [];

      fields.push({
        name: T('yt_resources'),
        value: [
          g.recording > 0
            ? T('yt_res_recording', { n: g.recording, cap: humanBytes(g.capacityBps), pct: Math.round(g.factor * 100) })
            : T('yt_res_idle', { cap: humanBytes(g.capacityBps) }),
          T('yt_res_slots', { used: g.running.length, max: g.maxConcurrent }),
        ].join('\n'),
      });

      if (g.running.length) {
        fields.push({
          name: T('yt_running_dl'),
          value: clip(g.running.map(r => {
            const cap = Number.isFinite(r.cap) ? T('yt_cap_max', { v: humanBytes(r.cap) }) : T('yt_cap_free');
            return `• ${clip(r.label, 55)}\n   ~${humanBytes(r.est)} · ${T('yt_rate', { rate: humanBytes(r.rate), cap })}${r.stopped ? ' ⏸️' : ''}`;
          }).join('\n'), 1000),
        });
      }
      if (snap.running.length || snap.queued.length) {
        const rows = [...snap.running, ...snap.queued].map(j => {
          const p = j.progress;
          const st = j.status === 'running' ? '▶️' : '⏳';
          return `${st} ${T('yt_job_line', { id: j.id, title: clip(j.title, 50), mode: modeLabel(T, j.mode), ext: j.ext.toUpperCase(), level: levelName(T, j.level) })}`
            + (p?.percent != null ? `\n   \`${bar(p.percent)}\` ${p.percent.toFixed(0)}%${p.total > 1 ? ` (${T('yt_video_n_short', { i: p.index, n: p.total })})` : ''}` : '');
        });
        fields.push({ name: T('yt_jobs', { n: rows.length }), value: clip(rows.join('\n'), 1000) });
      }
      if (g.waiting.length) {
        fields.push({ name: T('yt_waiting_slot', { n: g.waiting.length }), value: clip(g.waiting.map(w => `• ${clip(w.label, 70)}`).join('\n'), 1000) });
      }
      if (!snap.running.length && !snap.queued.length && !g.running.length && !g.waiting.length) {
        fields.push({ name: T('yt_state'), value: T('yt_nothing') });
      }
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: T('yt_queue_title'), fields, footer: T('yt_queue_footer') })] });
    }

    // ── CANCEL ────────────────────────────────────────────────────────────────
    if (sub === 'cancel') {
      const id = interaction.options.getInteger('job');
      const n = cancelJobs(id ?? 'all');
      if (!n) return interaction.editReply({ embeds: [err(id ? T('yt_no_job', { id }) : T('yt_nothing_cancel'))] });
      return interaction.editReply({ embeds: [ok(T('yt_cancelled_n', { n }))] });
    }

    // ── LIST ──────────────────────────────────────────────────────────────────
    if (sub === 'list') {
      const files = listYoutubeFiles();
      if (!files.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: T('yt_folder_empty') })] });
      const total = files.reduce((s, f) => s + f.size, 0);
      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.brand,
        title: T('yt_list_title'),
        description: clip(files.slice(0, 15).map(f => `\`${clip(f.rel, 75)}\` — ${humanBytes(f.size)}`).join('\n'), 3900),
        fields: [
          { name: T('yt_total'), value: T('yt_files_total', { n: files.length, size: humanBytes(total) }), inline: true },
          { name: T('yt_location'), value: `\`${YOUTUBE_DIR}\``, inline: true },
        ],
        footer: files.length > 15 ? T('yt_list_footer_more', { n: files.length }) : T('yt_list_footer'),
      })] });
    }
  },
};
