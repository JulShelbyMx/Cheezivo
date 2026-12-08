// src/handlers/music.js — /listen : lecteur audio dans un salon vocal.
//
// Pipeline (CPU minimal, aucun fichier sur disque) :
//   yt-dlp (bestaudio, stdout) ──▶ ffmpeg (→ Ogg/Opus 96 kbps) ──▶ @discordjs/voice
// Pas d'encodage Opus en JavaScript : ffmpeg produit déjà de l'Opus, discord.js n'a qu'à le relayer.
//
// ⚠️ Lire des flux YouTube hors de l'application YouTube va à l'encontre de ses conditions d'utilisation
// (YouTube peut aussi bloquer les IP de datacenters). Les sources sont donc isolées dans SOURCES :
// on peut en ajouter d'autres (fichiers locaux, radios, etc.) sans toucher au reste.
//
// Garde-fous (modifiables via .env) :
//   MUSIC_MAX_GUILDS   serveurs en lecture simultanée          (défaut 2)
//   MUSIC_MAX_QUEUE    pistes en file par serveur              (défaut 25)
//   MUSIC_MAX_MINUTES  durée max d'une piste                   (défaut 60)
//   MUSIC_MAX_PLAYLIST pistes max lues depuis une playlist     (défaut 1000, chargées par lots)
//   MUSIC_IDLE_SECONDS déconnexion si plus rien à jouer / seul (défaut 120)
import { spawn } from 'child_process';
import {
  joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus,
  entersState, StreamType, NoSubscriberBehavior,
} from '@discordjs/voice';
import { makeEmbed, Colors } from '../utils/index.js';
import { tr, runInGuildLang } from '../utils/lang.js';
import { ytCommonArgs, ytCookieFile } from './youtubeDownloader.js';

const envInt = (k, d) => { const v = parseInt(process.env[k], 10); return Number.isFinite(v) && v > 0 ? v : d; };
export const musicLimits = () => ({
  guilds: envInt('MUSIC_MAX_GUILDS', 2), queue: envInt('MUSIC_MAX_QUEUE', 25),
  minutes: envInt('MUSIC_MAX_MINUTES', 60), playlist: envInt('MUSIC_MAX_PLAYLIST', 1000), idle: envInt('MUSIC_IDLE_SECONDS', 120),
});

export class MusicError extends Error {}
const fail = (m) => { throw new MusicError(m); };

// ─── Sources ─────────────────────────────────────────────────────────────────
const YT_HOST = /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i;

function run(cmd, args, { timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn('nice', ['-n', '10', cmd, ...args]);
    let out = '', errOut = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new MusicError(tr('The search took too long. Try again.'))); }, timeout);
    p.stdout.on('data', d => { if (out.length < 5e6) out += d; });
    p.stderr.on('data', d => { if (errOut.length < 2e4) errOut += d; });
    p.on('error', () => { clearTimeout(t); reject(new MusicError(tr('yt-dlp is not installed on the server.'))); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve(out) : reject(Object.assign(new MusicError(explain(errOut)), { raw: errOut })); });
  });
}
function explain(e = '') {
  if (/confirm you.?re not a bot|Sign in to confirm/i.test(e)) return tr('YouTube is asking for a login (bot check). The owner can set `YOUTUBE_COOKIES_FILE` in the .env.');
  if (/Private video|members-only|age|unavailable|not available|removed/i.test(e)) return tr('This video is unavailable (private, removed, age/region restricted).');
  return tr('Could not read this video.');
}

export const __test = { states: null, refill: null };
export const SOURCES = {
  youtube: {
    /** Returns { tracks, playlist } (playlist = title or null) or throws MusicError. */
    async resolve(query, { from = 1, count = null } = {}) {
      let target, isList = false;
      if (/^https?:\/\//i.test(query)) {
        let u; try { u = new URL(query); } catch { fail(tr('Invalid link.')); }
        if (!YT_HOST.test(u.hostname)) fail(tr('Only YouTube links and search words are supported.'));
        const v = u.hostname.includes('youtu.be') ? u.pathname.slice(1) : u.searchParams.get('v');
        const list = u.searchParams.get('list');
        if (v) target = `https://www.youtube.com/watch?v=${encodeURIComponent(v)}`; // a video link wins over &list=
        else if (list && /^[\w-]{10,64}$/.test(list) && !/^(RD|UL)/.test(list)) { isList = true; target = `https://www.youtube.com/playlist?list=${encodeURIComponent(list)}`; }
        else fail(tr('Give a link to a video or to a playlist (YouTube mixes are not supported).'));
      } else target = `ytsearch1:${query}`;
      const base = [...await ytCommonArgs({ cookieFile: ytCookieFile() }), '--dump-single-json', '--skip-download', '--no-warnings'];
      const cap = musicLimits().queue;
      const args = isList
        ? [...base, '--flat-playlist', '--playlist-items', `${from}-${from + (count ?? cap) - 1}`, '--', target]
        : [...base, '--no-playlist', '--playlist-items', '1', '-f', 'bestaudio/best', '--', target];
      let j;
      try { j = JSON.parse(await run('yt-dlp', args, { timeout: isList ? 60_000 : 30_000 })); } catch (e) { if (e instanceof MusicError) throw e; fail(tr('Could not read this video.')); }
      const max = musicLimits().minutes * 60;
      const toTrack = (e) => ({ id: e.id, title: String(e.title ?? 'Unknown').slice(0, 150), url: `https://www.youtube.com/watch?v=${e.id}`, duration: e.duration ?? 0,
        author: String(e.uploader ?? e.channel ?? '').slice(0, 80), thumbnail: e.thumbnail ?? e.thumbnails?.at?.(-1)?.url ?? null, source: 'youtube' });
      if (isList) {
        const tracks = (j.entries ?? []).map((e, i) => ({ e, i })).filter(({ e }) => e?.id && !/^\[(private|deleted)/i.test(e.title ?? '') && !(e.duration && e.duration > max) && !(e.live_status === 'is_live')).map(({ e, i }) => ({ ...toTrack(e), idx: from + i }));
        if (!tracks.length && from === 1) fail(tr('No playable video found in this playlist.'));
        return { tracks, playlist: String(j.title ?? 'Playlist').slice(0, 100), raw: (j.entries ?? []).length, url: target };
      }
      const e = j.entries?.[0] ?? j;
      if (!e?.id) fail(tr('No result found.'));
      if (e.is_live || e.live_status === 'is_live') fail(tr('Live streams are not supported.'));
      if (e.duration && e.duration > max) fail(tr('Too long: maximum {0} minutes per track.', musicLimits().minutes));
      return { tracks: [toTrack(e)], playlist: null };
    },
    /** Opens an Ogg/Opus stream. Returns { stream, kill }. */
    async open(track) {
      const dl = spawn('nice', ['-n', '10', 'yt-dlp', ...await ytCommonArgs({ cookieFile: ytCookieFile() }), '-q', '--no-warnings', '--no-playlist', '-f', 'bestaudio/best', '-o', '-', '--', track.url],
        { stdio: ['ignore', 'pipe', 'pipe'] });
      const ff = spawn('nice', ['-n', '10', 'ffmpeg', '-hide_banner', '-loglevel', 'error', '-i', 'pipe:0', '-vn', '-map_metadata', '-1',
        '-t', String(musicLimits().minutes * 60), '-c:a', 'libopus', '-ar', '48000', '-ac', '2', '-b:a', '96k', '-application', 'audio', '-f', 'ogg', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
      dl.stdout.pipe(ff.stdin);
      for (const s of [dl.stdout, ff.stdin, dl.stderr, ff.stderr, ff.stdout]) s.on('error', () => {});
      let errOut = '';
      dl.stderr.on('data', d => { if (errOut.length < 2e4) errOut += d; });
      const kill = () => { for (const p of [dl, ff]) { try { p.kill('SIGKILL'); } catch {} } };
      dl.on('error', kill); ff.on('error', kill);
      return { stream: ff.stdout, kill, errOut: () => errOut };
    },
  },
};

// ─── State per server ────────────────────────────────────────────────────────
const states = new Map(); // guildId → state

export const getState = (guildId) => states.get(guildId) ?? null;
export const activeCount = () => states.size;

function say(state, build) {
  runInGuildLang(state.guildId, async () => {
    const ch = state.client.channels.cache.get(state.textChannelId);
    if (ch?.isTextBased?.()) await ch.send({ ...build(), allowedMentions: { parse: [] } }).catch(() => {});
  }).catch(() => {});
}

function clearIdle(s) { if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null; } }
function armIdle(s) {
  clearIdle(s);
  s.idleTimer = setTimeout(() => destroy(s.guildId, tr('Nothing left to play — I left the voice channel.')), musicLimits().idle * 1000);
}

export function destroy(guildId, message = null) {
  const s = states.get(guildId); if (!s) return;
  states.delete(guildId);
  clearIdle(s); clearTimeout(s.aloneTimer); s.queue.length = 0; s.current = null;
  try { s.proc?.kill(); } catch {}
  try { s.player.removeAllListeners(); s.player.stop(true); } catch {}
  try { s.connection.removeAllListeners(); s.connection.destroy(); } catch {}
  if (message) say(s, () => ({ embeds: [makeEmbed({ color: Colors.brand, description: `🧀 ${message}` })] }));
}

async function refill(s) {
  const f = s.feed, L = musicLimits();
  if (!f || f.done || f.loading || s.queue.length >= 5) return;
  f.loading = true;
  try {
    const count = Math.min(L.queue - s.queue.length, 20, L.playlist - (f.next - 1));
    if (count <= 0) { f.done = true; return; }
    const r = await SOURCES.youtube.resolve(f.url, { from: f.next, count });
    if (s.feed !== f) return; // cleared / replaced meanwhile
    for (const t of r.tracks) t.requestedBy = f.requestedBy;
    s.queue.push(...r.tracks);
    f.next += count;
    if (r.raw < count || f.next - 1 >= L.playlist) f.done = true;
  } catch { f.done = true; } finally { f.loading = false; }
  if (states.get(s.guildId) !== s || s.current) return;
  if (s.queue.length) playNext(s);
  else if (!f.done) refill(s).catch(() => {});   // a whole batch was filtered out: ask for the next one
  else armIdle(s);
}

async function playNext(s) {
  clearIdle(s);
  refill(s).catch(() => {});
  if (s.destroyed || states.get(s.guildId) !== s) return;
  let next = s.queue.shift();
  if (!next) { s.current = null; if (!s.feed || s.feed.done) armIdle(s); return; }
  s.current = next; s.startedAt = Date.now();
  try {
    const src = SOURCES[next.source];
    const { stream, kill, errOut } = await src.open(next);
    s.proc = { kill };
    const res = createAudioResource(stream, { inputType: StreamType.OggOpus });
    res.playStream.on('error', () => {});
    s.player.play(res);
    s.errOut = errOut;
    say(s, () => ({ embeds: [nowPlayingEmbed(next)] }));
  } catch (e) {
    say(s, () => ({ embeds: [makeEmbed({ color: Colors.error, description: `❌ ${tr('Could not play **{0}**.', next.title)}` })] }));
    s.current = null; return playNext(s);
  }
}

function onTrackEnd(s) {
  try { s.proc?.kill(); } catch {}
  s.proc = null;
  const ended = s.current, mode = s.skipping; // false | true (next) | 'back'
  s.skipping = false;
  // A track that ends within 2 s with an error output = failed stream (blocked, deleted…)
  const tooFast = ended && Date.now() - s.startedAt < 2500 && ended.duration > 10 && !mode;
  if (tooFast) {
    const reason = explain(s.errOut?.() ?? '');
    say(s, () => ({ embeds: [makeEmbed({ color: Colors.error, description: `❌ ${tr('**{0}** stopped right away: {1}', ended.title, reason)}` })] }));
  } else if (ended && mode !== 'back') {
    s.history.push(ended); if (s.history.length > 10) s.history.shift();
    if (s.loop === 'track' && !mode) s.queue.unshift(ended);
    else if (s.loop === 'queue') s.queue.push(ended);
  }
  playNext(s);
}

export function nowPlayingEmbed(t, extra = {}) {
  return makeEmbed({ color: Colors.brand, title: tr('🎶 Now playing'), url: t.url, thumbnail: t.thumbnail ?? undefined,
    description: `**[${t.title}](${t.url})**\n${t.author ? t.author + ' · ' : ''}${fmt(t.duration)}${t.requestedBy ? `\n${tr('Requested by <@{0}>', t.requestedBy)}` : ''}`, ...extra });
}
export const fmt = (sec) => { if (!sec) return '—'; const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = Math.floor(sec % 60); return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s).padStart(2, '0')}`; };

/** Adds a track; creates the voice session if needed. Returns { position } (0 = starts now). */
export async function enqueue({ client, guild, voiceChannel, textChannelId, tracks, feed = null }) {
  const L = musicLimits();
  let s = states.get(guild.id);
  if (s && s.channelId !== voiceChannel.id) fail(tr('I am already playing in <#{0}>. Join that channel or stop the music first.', s.channelId));
  if (!s) {
    if (states.size >= L.guilds) fail(tr('Too many servers are listening right now. Try again in a few minutes.'));
    const me = guild.members.me, perms = voiceChannel.permissionsFor(me);
    if (!perms?.has(['ViewChannel', 'Connect', 'Speak'])) fail(tr('I need the **Connect** and **Speak** permissions in that voice channel.'));
    if (voiceChannel.full && !perms.has('MoveMembers')) fail(tr('That voice channel is full.'));
    const connection = joinVoiceChannel({ channelId: voiceChannel.id, guildId: guild.id, adapterCreator: guild.voiceAdapterCreator, selfDeaf: true });
    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    s = { client, guildId: guild.id, channelId: voiceChannel.id, textChannelId, connection, player, queue: [], history: [], current: null, loop: 'off', skipping: false, idleTimer: null, proc: null, startedAt: 0 };
    states.set(guild.id, s);
    try { await entersState(connection, VoiceConnectionStatus.Ready, 20_000); }
    catch { destroy(guild.id); fail(tr('I could not join the voice channel.')); }
    connection.subscribe(player);
    player.on('stateChange', (o, n) => { if (n.status === AudioPlayerStatus.Idle && o.status !== AudioPlayerStatus.Idle) onTrackEnd(s); });
    player.on('error', () => {});
    connection.on('stateChange', async (_, n) => {
      if (n.status !== VoiceConnectionStatus.Disconnected) return;
      try { await Promise.race([entersState(connection, VoiceConnectionStatus.Signalling, 5000), entersState(connection, VoiceConnectionStatus.Connecting, 5000)]); }
      catch { if (states.get(guild.id) === s) destroy(guild.id); }
    });
  }
  s.textChannelId = textChannelId;
  const free = L.queue - s.queue.length;
  if (free <= 0) fail(tr('The queue is full ({0} tracks).', L.queue));
  const added = tracks.slice(0, free);
  const wasBusy = !!s.current || s.player.state.status !== AudioPlayerStatus.Idle;
  const position = wasBusy ? s.queue.length + 1 : 0; // position of the first added track (0 = starts now)
  s.queue.push(...added);
  if (feed) s.feed = typeof feed === 'function' ? feed(added.length) : feed; // { url, next, done, loading } : the rest of the playlist, loaded in batches while playing
  if (!s.current && s.player.state.status === AudioPlayerStatus.Idle) await playNext(s);
  return { position, added: added.length, dropped: tracks.length - added.length, state: s };
}

// ─── Controls ────────────────────────────────────────────────────────────────
export function skip(s) { if (!s.current) return false; s.skipping = true; s.player.stop(true); return true; }
/** Plays the previous track again (the current one comes right after it). */
export function back(s) {
  const prev = s.history.pop(); if (!prev) return false;
  if (s.current) { s.queue.unshift(s.current); s.queue.unshift(prev); s.skipping = 'back'; s.player.stop(true); }
  else { s.queue.unshift(prev); playNext(s); }
  return true;
}
export function clearQueue(s) { const n = s.queue.length; s.queue.length = 0; if (s.feed) s.feed.done = true; s.feed = null; return n; }
export const pause = (s) => s.player.pause();
export const resume = (s) => s.player.unpause();
export function setLoop(s, mode) { s.loop = mode; }
export function shuffle(s) { for (let i = s.queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [s.queue[i], s.queue[j]] = [s.queue[j], s.queue[i]]; } }
export function removeAt(s, n) { return n >= 1 && n <= s.queue.length ? s.queue.splice(n - 1, 1)[0] : null; }

/** Called from the voiceStateUpdate event: leave when the bot ends up alone, or was disconnected by a moderator. */
export function onVoiceState(oldState, newState) {
  const guild = newState.guild ?? oldState.guild;
  const s = states.get(guild.id); if (!s) return;
  const me = guild.members.me;
  if (oldState.id === me?.id && !newState.channelId) return destroy(guild.id); // kicked from the channel
  const ch = guild.channels.cache.get(s.channelId);
  const humans = ch?.members?.filter(m => !m.user.bot).size ?? 0;
  if (humans === 0) {
    clearTimeout(s.aloneTimer);
    s.aloneTimer = setTimeout(() => {
      const c = guild.channels.cache.get(s.channelId);
      if (states.get(guild.id) === s && !(c?.members?.filter(m => !m.user.bot).size)) destroy(guild.id, tr('Everybody left — I left the voice channel.'));
    }, musicLimits().idle * 1000);
  } else clearTimeout(s.aloneTimer);
}

__test.states = states; __test.refill = refill; __test.playNext = playNext;
