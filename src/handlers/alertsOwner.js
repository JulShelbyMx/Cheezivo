// src/handlers/alertsOwner.js — sous-commandes de /alertes réservées au propriétaire du bot (enregistrement des lives, VOD, stockage).
import path from 'path';
import { ok, err, makeEmbed, Colors } from '../utils/index.js';
import { TwitchAlert } from '../models/index.js';
import { LOCAL_ENABLED, B2_ENABLED, getStorageStatus, humanBytes } from './storage.js';
import { twitchApi } from './twitch.js';
import { freeSlots, governorSnapshot } from './governor.js';
import { enqueueDownload, isQueuedOrProcessing, extractVodId } from './vodDownloader.js';
import { resolveMsg } from '../utils/lang.js';

/** `interaction` est déjà différée (deferReply). Retourne true si la sous-commande a été traitée. */
export async function runOwnerSub(sub, interaction, T) {
      // ── SKIP-RECORD : « ne pas enregistrer CE live » ─────────────────────────
    if (sub === 'skip-record') {
      const login = interaction.options.getString('streamer').toLowerCase().trim();
      const alert = await TwitchAlert.findOne({ guildId: interaction.guild.id, twitchLogin: login });
      if (!alert) return interaction.editReply({ embeds: [err(T('tw_no_alert', { login }))] });
      if (!alert.recordEnabled) return interaction.editReply({ embeds: [err(T('tw_skip_no_record', { login }))] });

      // Id du live en cours, demandé directement à Twitch (marche même si le bot ne l'a pas encore détecté)
      let streamId = '';
      try { const d = await twitchApi(`streams?user_login=${encodeURIComponent(login)}`); streamId = d.data?.[0]?.id ?? ''; }
      catch { streamId = alert.lastOnline ? (alert.lastStreamId || '') : ''; }
      if (!streamId) return interaction.editReply({ embeds: [err(T('tw_skip_not_live', { login }))] });

      // Mémorisé en base (survit à un redémarrage du bot) pour TOUS les serveurs qui suivent ce streamer : un seul enregistrement par streamer
      await TwitchAlert.updateMany({ twitchLogin: login }, { $set: { recordSkipStreamId: streamId } });
      const { skipRecording } = await import('./recorder.js');
      const res = await skipRecording(login, streamId);

      const lines = [T('tw_skip_done', { login })];
      if (!res) lines.push(T('tw_skip_nothing'));
      else {
        if (res.localDeleted) lines.push(T('tw_skip_local'));
        if (res.b2Deleted) lines.push(T('tw_skip_b2', { n: res.b2Deleted }));
        if (res.b2Failed) lines.push(T('tw_skip_b2_fail', { err: String(res.b2Error ?? '?').slice(0, 150) }));
        if (!res.localDeleted && !res.b2Deleted && !res.b2Failed) lines.push(T('tw_skip_nothing'));
      }
      lines.push(T('tw_skip_next'));
      return interaction.editReply({ embeds: [ok(lines.join('\n'))] });
    }

    // ── DOWNLOAD (VOD, separate from live recording) ────────────────────────────
    if (sub === 'download') {
      const url = interaction.options.getString('url').trim();

      if (!/twitch\.tv\/videos\/\d+/.test(url)) {
        return interaction.editReply({ embeds: [err(T('tw_dl_badurl'))] });
      }
      if (!LOCAL_ENABLED && !B2_ENABLED) {
        return interaction.editReply({ embeds: [err(T('tw_storage_error'))] });
      }

      const vodId = extractVodId(url);
      if (vodId && isQueuedOrProcessing(vodId)) {
        return interaction.editReply({ embeds: [err(T('tw_dl_dup'))] });
      }

      const gov = governorSnapshot();
      const waiting = freeSlots() === 0;
      const channel = interaction.channel;

      await interaction.editReply({
        embeds: [makeEmbed({
          color: Colors.brand,
          title: T(waiting ? 'tw_dl_wait_title' : 'tw_dl_req_title'),
          description: waiting
            ? T('tw_dl_wait_desc', { running: gov.running.length, max: gov.maxConcurrent })
            : gov.recording > 0
              ? T('tw_dl_rec_desc', { n: gov.recording })
              : gov.running.length > 0
                ? T('tw_dl_shared_desc')
                : T('tw_dl_fetch_desc'),
        })],
      });

      // We do not block the interaction (a long VOD can outlive Discord's interaction
      // token): progress is posted as real channel messages, like live recording.
      enqueueDownload(url, {
        twitchApi,
        onStart: (meta) => {
          channel?.send({
            embeds: [makeEmbed({
              color: Colors.brand,
              title: T('tw_dl_start_title'),
              description: meta
                ? `**${meta.title}**${meta.uploader ? T('tw_dl_by', { uploader: meta.uploader }) : ''}`
                : T('tw_dl_vod', { id: vodId }),
              footer: T('tw_dl_start_footer'),
            })],
          }).catch(() => {});
        },
      }).then((result) => {
        if (result.ok) {
          channel?.send({
            embeds: [makeEmbed({
              color: Colors.success,
              title: T('tw_dl_done_title'),
              fields: [
                { name: T('tw_dl_file'), value: `\`download/${path.basename(result.path)}\`` },
                { name: T('tw_dl_size'), value: humanBytes(result.size), inline: true },
              ],
              footer: T('tw_dl_done_footer'),
            })],
          }).catch(() => {});
        } else {
          channel?.send({ embeds: [err(resolveMsg(result.reason, T))] }).catch(() => {});
        }
      }).catch((e) => {
        channel?.send({ embeds: [err(T('tw_dl_unexpected', { msg: e.message }))] }).catch(() => {});
      });

      return true;
    }

    // ── STORAGE ───────────────────────────────────────────────────────────────
    if (sub === 'storage') {
      const st = await getStorageStatus();
      const fields = [];

      if (st.local.enabled) {
        const pct = st.local.max > 0 ? Math.min(100, Math.round((st.local.used / st.local.max) * 100)) : 0;
        const filled = Math.round(pct / 5);
        const bar = '█'.repeat(filled) + '░'.repeat(20 - filled);
        fields.push({
          name: T('tw_st_disk'),
          value: [
            `\`${bar}\` **${pct}%**`,
            T('tw_st_used', { used: humanBytes(st.local.used), max: humanBytes(st.local.max) }),
            T('tw_st_rec', { size: humanBytes(st.local.recordUsed), n: st.local.sessions }),
            T('tw_st_vod', { size: humanBytes(st.local.downloadUsed), n: st.local.downloads }),
            T('tw_st_yt', { size: humanBytes(st.local.youtubeUsed), n: st.local.youtubeFiles }),
            T('tw_st_free', { free: humanBytes(st.local.free) }),
            T('tw_st_retention', { ret: st.local.retentionDays > 0 ? T('tw_days', { n: st.local.retentionDays }) : T('tw_unlimited'), policy: st.local.policy }),
          ].join('\n'),
        });

        if (st.local.recent.length) {
          fields.push({
            name: T('tw_st_recent_live'),
            value: st.local.recent
              .map(s => `\`record/${s.login}/${s.label}\` — ${humanBytes(s.size)}`)
              .join('\n'),
          });
        }

        if (st.local.recentYoutube.length) {
          fields.push({
            name: T('tw_st_recent_yt'),
            value: st.local.recentYoutube
              .map(d => `\`youtube/${d.rel}\` — ${humanBytes(d.size)}`)
              .join('\n').slice(0, 1020),
          });
        }

        if (st.local.recentDownloads.length) {
          fields.push({
            name: T('tw_st_recent_vod'),
            value: st.local.recentDownloads
              .map(d => `\`download/${d.name}\` — ${humanBytes(d.size)}`)
              .join('\n'),
          });
        }
      }

      if (st.b2.enabled) {
        fields.push({
          name: T('tw_st_b2'),
          value: st.b2.accounts
            .map(a => T('tw_st_b2acc', { i: a.index, used: humanBytes(a.used), max: humanBytes(a.threshold) }))
            .join('\n') || T('tw_st_noacc'),
        });
      }

      if (!fields.length) fields.push({ name: T('tw_st_none'), value: T('tw_storage_error') });

      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.brand,
        title: T('tw_st_title', { mode: st.mode }),
        fields,
        footer: T('tw_st_footer'),
      })] });
    }

  return false;
}
