// src/handlers/twitch.js — Twitch alerts (polling every 30s)
import { EmbedBuilder } from 'discord.js';
import { TwitchAlert } from '../models/index.js';
import { Colors } from '../utils/index.js';
import { startRecording, stopRecording } from './recorder.js';
import { tFor } from '../utils/lang.js';
import { mentionOf } from './alerts.js';

let twitchToken = null;
let tokenExpiry  = 0;

// ── OAuth token (exporté : réutilisé par vodDownloader.js pour les métadonnées) ─
export async function getToken() {
  if (twitchToken && Date.now() < tokenExpiry) return twitchToken;
  const res = await fetch('https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id:     process.env.TWITCH_CLIENT_ID,
      client_secret: process.env.TWITCH_CLIENT_SECRET,
      grant_type:    'client_credentials',
    }),
  });
  if (!res.ok) throw new Error(`Twitch auth failed: ${res.status}`);
  const data = await res.json();
  twitchToken = data.access_token;
  tokenExpiry  = Date.now() + (data.expires_in - 60) * 1000;
  return twitchToken;
}

export async function twitchApi(path) {
  const token = await getToken();
  const res = await fetch(`https://api.twitch.tv/helix/${path}`, {
    headers: {
      'Authorization': `Bearer ${token}`,
      'Client-Id':     process.env.TWITCH_CLIENT_ID,
    },
  });
  if (!res.ok) throw new Error(`Twitch API ${path} -> ${res.status}`);
  return res.json();
}

// ── Main poll ─────────────────────────────────────────────────────────────────
export async function checkTwitchAlerts(client) {
  if (!process.env.TWITCH_CLIENT_ID || !process.env.TWITCH_CLIENT_SECRET) return;

  const alerts = await TwitchAlert.find({}).catch(() => []);
  if (!alerts.length) return;

  const logins = [...new Set(alerts.map(a => a.twitchLogin))];
  const query  = logins.map(l => `user_login=${l}`).join('&');

  let streams = [], users = [], channels = [];
  try {
    const [streamData, userData] = await Promise.all([
      twitchApi(`streams?${query}&first=100`),
      twitchApi(`users?${logins.map(l => `login=${l}`).join('&')}`),
    ]);
    streams = streamData.data ?? [];
    users   = userData.data   ?? [];

    // /channels requires broadcaster_id
    if (users.length > 0) {
      const idQuery     = users.map(u => `broadcaster_id=${u.id}`).join('&');
      const channelData = await twitchApi(`channels?${idQuery}`);
      channels = channelData.data ?? [];
    }
  } catch (e) {
    console.error('[Twitch] API error:', e.message);
    return;
  }

  const streamMap  = Object.fromEntries(streams.map(s  => [s.user_login.toLowerCase(),       s]));
  const userMap    = Object.fromEntries(users.map(u    => [u.login.toLowerCase(),             u]));
  const channelMap = Object.fromEntries(channels.map(c => [c.broadcaster_login.toLowerCase(), c]));

  for (const alert of alerts) {
    try {
      const login   = alert.twitchLogin.toLowerCase();
      const stream  = streamMap[login]  ?? null;
      const user    = userMap[login]    ?? null;
      const channel = channelMap[login] ?? null;
      const isLive  = !!stream;

      const guild = client.guilds.cache.get(alert.guildId);
      if (!guild) continue;
      const ch = guild.channels.cache.get(alert.channelId);
      if (!ch) continue;

      const ping = mentionOf(alert);
      const T = await tFor(alert.guildId);

      // ── Went live ──────────────────────────────────────────────────────────
      if (isLive && !alert.lastOnline) {
        const embed = new EmbedBuilder()
          .setColor('#9146FF')
          .setAuthor({
            name: T('tw_n_live_author', { name: stream.user_name }),
            iconURL: user?.profile_image_url,
            url: `https://twitch.tv/${login}`,
          })
          .setTitle(stream.title || T('tw_n_notitle'))
          .setURL(`https://twitch.tv/${login}`)
          .addFields(
            { name: T('tw_n_game'), value: stream.game_name || T('tw_n_unset'), inline: true },
            { name: T('tw_n_viewers'), value: `${stream.viewer_count}`, inline: true },
          )
          .setImage(`https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-1280x720.jpg?t=${Date.now()}`)
          .setFooter({ text: 'Twitch' })
          .setTimestamp();

        await ch.send({ content: T('tw_n_live_msg', { ping, name: stream.user_name }), embeds: [embed] }).catch(() => {});

        await TwitchAlert.updateOne({ _id: alert._id }, {
          lastOnline:   true,
          lastTitle:    stream.title,
          lastGameName: stream.game_name,
          lastStreamId: stream.id,
        });

        if (alert.recordEnabled && alert.recordSkipStreamId !== stream.id) {   // sauf si /alertes skip-record a été demandé pour ce live
          try {
            startRecording(client, alert, stream.id);
          } catch (e) {
            console.error(`[Recorder] Could not start recording for ${login}:`, e.message);
          }
        }
      }

      // ── Went offline ──────────────────────────────────────────────────────
      else if (!isLive && alert.lastOnline) {
        const embed = new EmbedBuilder()
          .setColor('#747F8D')
          .setAuthor({
            name: T('tw_n_end_author', { name: user?.display_name ?? login }),
            iconURL: user?.profile_image_url,
          })
          .setDescription(T('tw_n_end_desc', { name: user?.display_name ?? login }))
          .setTimestamp();

        if (alert.notifyOffline !== false) await ch.send({ content: T('tw_n_end_msg', { ping, name: user?.display_name ?? login }), embeds: [embed] }).catch(() => {});

        await TwitchAlert.updateOne({ _id: alert._id }, {
          lastOnline:   false,
          lastTitle:    channel?.title     ?? '',
          lastGameName: channel?.game_name ?? '',
          lastStreamId: '',
        });

        if (alert.recordEnabled) {
          stopRecording(login);
        }
      }

      // ── Title / game changed (online OR offline) ───────────────────────────
      else {
        const currentTitle = channel?.title     ?? '';
        const currentGame  = channel?.game_name ?? '';
        const titleChanged = currentTitle !== alert.lastTitle    && alert.lastTitle    !== '';
        const gameChanged  = currentGame  !== alert.lastGameName && alert.lastGameName !== '';

        if (alert.notifyChanges === false) {
          // alerte sans « changements » : on met l'état à jour en silence (sinon l'activer plus tard enverrait un vieux changement)
          if (titleChanged || gameChanged) await TwitchAlert.updateOne({ _id: alert._id }, { lastTitle: currentTitle, lastGameName: currentGame });
        } else if (titleChanged || gameChanged) {
          const fields = [];
          if (titleChanged) fields.push(
            { name: T('tw_n_old_title'), value: alert.lastTitle || T('tw_n_none'), inline: false },
            { name: T('tw_n_new_title'), value: currentTitle || T('tw_n_none'), inline: false },
          );
          if (gameChanged) fields.push(
            { name: T('tw_n_old_game'), value: alert.lastGameName || T('tw_n_none'), inline: true },
            { name: T('tw_n_new_game'), value: currentGame || T('tw_n_none'), inline: true },
          );

          const embed = new EmbedBuilder()
            .setColor(isLive ? '#9146FF' : '#747F8D')
            .setAuthor({
              name: T('tw_n_chg_author', { name: user?.display_name ?? login }),
              iconURL: user?.profile_image_url,
              url: `https://twitch.tv/${login}`,
            })
            .setDescription(isLive ? T('tw_n_now_live') : T('tw_n_now_off'))
            .addFields(fields)
            .setURL(`https://twitch.tv/${login}`)
            .setTimestamp();

          await ch.send({
            content: T('tw_n_chg_msg', { ping, name: user?.display_name ?? login }),
            embeds: [embed],
          }).catch(() => {});

          await TwitchAlert.updateOne({ _id: alert._id }, {
            lastTitle:    currentTitle,
            lastGameName: currentGame,
          });
        }
      }

      // ── New VOD published ─────────────────────────────────────────────────
      if (alert.vodAlerts && user) {
        try {
          const vodData = await twitchApi(`videos?user_id=${user.id}&type=archive&first=1`);
          const latestVod = vodData.data?.[0] ?? null;

          if (latestVod && latestVod.id !== alert.lastVodId) {
            // Skip on first run (lastVodId not set yet) — just save it silently
            if (alert.lastVodId) {
              const duration = latestVod.duration; // e.g. "3h20m40s"
              const thumb = latestVod.thumbnail_url
                ?.replace('%{width}', '1280')
                ?.replace('%{height}', '720') ?? null;

              const embed = new EmbedBuilder()
                .setColor('#9146FF')
                .setAuthor({
                  name: T('tw_n_vod_author', { name: user.display_name }),
                  iconURL: user.profile_image_url,
                  url: latestVod.url,
                })
                .setTitle(latestVod.title || T('tw_n_vod_untitled'))
                .setURL(latestVod.url)
                .addFields(
                  { name: T('tw_n_duration'), value: duration, inline: true },
                  { name: T('tw_n_published'), value: `<t:${Math.floor(new Date(latestVod.published_at).getTime() / 1000)}:D>`, inline: true },
                  { name: T('tw_n_link'), value: `[${T('tw_n_watch')}](${latestVod.url})`, inline: false },
                )
                .setFooter({ text: 'Twitch VOD' })
                .setTimestamp();

              if (thumb) embed.setImage(thumb);

              await ch.send({
                content: T('tw_n_vod_msg', { ping, name: user.display_name }),
                embeds: [embed],
              }).catch(() => {});
            }

            await TwitchAlert.updateOne({ _id: alert._id }, { lastVodId: latestVod.id });
          }
        } catch (e) {
          console.error(`[Twitch] VOD check error for ${login}:`, e.message);
        }
      }

    } catch (e) {
      console.error(`[Twitch] Alert error for ${alert.twitchLogin}:`, e.message);
    }
  }
}
