// src/handlers/alerts.js — surveillance YouTube / Kick / TikTok pour /alertes (Twitch reste dans handlers/twitch.js).
// Les « plans » (quoi annoncer, quel nouvel état mémoriser) sont des fonctions pures, testées sans Discord ni réseau.
import { EmbedBuilder } from 'discord.js';
import { Alert } from '../models/index.js';
import { tFor } from '../utils/lang.js';
import { fetchYoutube, fetchKick, fetchTiktok, fetchTiktokLive, isYoutubeShort } from './platforms.js';

// Aucune limite d'âge : tout nouveau contenu (absent de la liste « déjà vu » mémorisée à la création) est annoncé, même après une panne.
export const MAX_PER_POLL = 5;               // garde-fou anti-flood : au plus 5 annonces de contenu par alerte et par passage (les plus récentes)
const SEEN_KEEP = 60;

export const COLORS = { youtube: '#FF0000', kick: '#53FC18', tiktok: '#FE2C55', twitch: '#9146FF' };
export const PLATFORM_LABEL = { twitch: 'Twitch', youtube: 'YouTube', kick: 'Kick', tiktok: 'TikTok' };
export const PLATFORM_EMOJI = { twitch: '🎮', youtube: '▶️', kick: '🟢', tiktok: '🎵' };

/** Texte de mention : rôle (id du serveur = @everyone), sinon utilisateur, sinon rien. */
export function mentionOf(a) {
  if (a.pingRoleId) return (a.pingRoleId === a.guildId ? '@everyone ' : `<@&${a.pingRoleId}> `);
  return a.pingUserId ? `<@${a.pingUserId}> ` : '';
}

const trimSeen = (ids) => [...new Set(ids)].slice(-SEEN_KEEP);

// ─── Plans purs ───────────────────────────────────────────────────────────────
export async function planYoutube(alert, snap, { now = Date.now(), isShort = isYoutubeShort } = {}) {
  const n = alert.notify ?? {}, st = alert.state ?? {};
  const seen = new Set(st.seen ?? []), msgs = [];
  let live = !!st.live, streamId = st.streamId ?? '';
  const liveNow = snap.live ?? null;

  if (n.live !== false && snap.liveChecked) {
    if (liveNow && (!live || streamId !== liveNow.id)) { msgs.push({ kind: 'live', item: liveNow }); live = true; streamId = liveNow.id; seen.add(liveNow.id); }
    else if (!liveNow && live) { live = false; streamId = ''; }
  }

  const fresh = (snap.items ?? []).filter(i => !seen.has(i.id)).sort((a, b) => a.published - b.published);
  const contents = [];
  for (const it of fresh) {
    seen.add(it.id);
    if (liveNow?.id === it.id) continue;                                   // c'est le direct, déjà annoncé comme tel
    const short = it.short || (!it.short && await isShort(it.id));
    if (short ? n.shorts !== false : n.videos !== false) contents.push({ kind: short ? 'short' : 'video', item: it });
  }
  msgs.push(...contents.slice(-MAX_PER_POLL));
  return { msgs, state: { live, streamId, seen: trimSeen([...seen]) } };
}

export function planKick(alert, snap) {
  const n = alert.notify ?? {}, st = alert.state ?? {}, msgs = [];
  let { live = false, title = '', category = '', streamId = '' } = st;
  if (snap.live && !live) {
    msgs.push({ kind: 'live', snap }); live = true; title = snap.title; category = snap.category; streamId = snap.streamId;
  } else if (!snap.live && live) {
    if (n.offline) msgs.push({ kind: 'offline', snap });
    live = false; streamId = ''; if (snap.titleKnown) { title = snap.title; category = snap.category; }
  } else if (snap.titleKnown) {
    const tc = snap.title !== title && title !== '', cc = snap.category !== category && category !== '';
    if ((tc || cc) && n.changes) msgs.push({ kind: 'changes', snap, old: { title, category }, titleChanged: tc, categoryChanged: cc });
    title = snap.title; category = snap.category;
  }
  return { msgs, state: { live, title, category, streamId, seen: st.seen ?? [] } };
}

export function planTiktok(alert, snap, { now = Date.now() } = {}) {
  const seen = new Set(alert.state?.seen ?? []);
  const fresh = (snap.items ?? []).filter(i => !seen.has(i.id)).sort((a, b) => a.published - b.published);
  const msgs = fresh.slice(-MAX_PER_POLL).map(item => ({ kind: 'post', item }));
  for (const i of fresh) seen.add(i.id);
  return { msgs, state: { seen: trimSeen([...seen]) } };
}

/** Direct TikTok : même logique que Kick (début, fin en option). Ne touche pas à la liste des posts déjà vus. */
export function planTiktokLive(alert, snap) {
  const n = alert.notify ?? {}, st = alert.state ?? {}, msgs = [];
  let live = !!st.live, streamId = st.streamId ?? '';
  if (snap.live && (!live || streamId !== snap.streamId)) { if (n.live !== false) msgs.push({ kind: 'live', snap }); live = true; streamId = snap.streamId; }
  else if (!snap.live && live) { if (n.offline) msgs.push({ kind: 'offline', snap }); live = false; streamId = ''; }
  return { msgs, state: { live, streamId } };
}

// ─── Messages ─────────────────────────────────────────────────────────────────
export function buildMessage(alert, m, T) {
  const ping = mentionOf(alert), name = alert.name || alert.account, color = COLORS[alert.platform];
  const e = new EmbedBuilder().setColor(color).setTimestamp();
  if (alert.platform === 'youtube') {
    const it = m.item;
    // l'URL dans le message : Discord affiche alors le lecteur intégré de YouTube
    return { content: `${T(m.kind === 'live' ? 'al_n_yt_live_msg' : m.kind === 'short' ? 'al_n_yt_short_msg' : 'al_n_yt_video_msg', { ping, name })}\n${it.url}` };
  }
  if (alert.platform === 'tiktok' && (m.kind === 'live' || m.kind === 'offline')) {
    const sn = m.snap;
    if (m.kind === 'offline') { e.setColor('#747F8D').setAuthor({ name: T('tw_n_end_author', { name }) }).setDescription(T('tw_n_end_desc', { name })); return { content: T('tw_n_end_msg', { ping, name }), embeds: [e] }; }
    e.setAuthor({ name: T('al_n_tt_live_author', { name }), url: sn.url }).setTitle(sn.title || T('tw_n_notitle')).setURL(sn.url).addFields({ name: T('tw_n_viewers'), value: String(sn.viewers ?? 0), inline: true }).setFooter({ text: 'TikTok' });
    if (sn.thumb) e.setImage(sn.thumb);
    return { content: `${T('al_n_tt_live_msg', { ping, name })}\n${sn.url}`, embeds: [e] };
  }
  if (alert.platform === 'tiktok') {
    const it = m.item;
    e.setAuthor({ name: T('al_n_tt_author', { name }), url: it.url }).setTitle(it.title ? it.title.slice(0, 250) : T('al_n_tt_untitled')).setURL(it.url).setFooter({ text: 'TikTok' });
    if (it.thumb) e.setImage(it.thumb);
    return { content: `${T('al_n_tt_msg', { ping, name })}\n${it.url}`, embeds: [e] };
  }
  // kick
  const s = m.snap, url = s.url || alert.url;
  if (m.kind === 'live') {
    e.setAuthor({ name: T('tw_n_live_author', { name: s.name || name }), iconURL: s.avatar || undefined, url }).setTitle(s.title || T('tw_n_notitle')).setURL(url)
      .addFields({ name: T('al_n_category'), value: s.category || T('tw_n_unset'), inline: true }, { name: T('tw_n_viewers'), value: String(s.viewers ?? 0), inline: true }).setFooter({ text: 'Kick' });
    if (s.thumb) e.setImage(s.thumb);
    return { content: T('tw_n_live_msg', { ping, name: s.name || name }), embeds: [e] };
  }
  if (m.kind === 'offline') {
    e.setColor('#747F8D').setAuthor({ name: T('tw_n_end_author', { name }), iconURL: s.avatar || undefined }).setDescription(T('tw_n_end_desc', { name }));
    return { content: T('tw_n_end_msg', { ping, name }), embeds: [e] };
  }
  const fields = [];
  if (m.titleChanged) fields.push({ name: T('tw_n_old_title'), value: m.old.title || T('tw_n_none') }, { name: T('tw_n_new_title'), value: s.title || T('tw_n_none') });
  if (m.categoryChanged) fields.push({ name: T('al_n_old_category'), value: m.old.category || T('tw_n_none'), inline: true }, { name: T('al_n_new_category'), value: s.category || T('tw_n_none'), inline: true });
  e.setAuthor({ name: T('tw_n_chg_author', { name }), iconURL: s.avatar || undefined, url }).setURL(url).setDescription(T('tw_n_now_live')).addFields(fields).setFooter({ text: 'Kick' });
  return { content: T('tw_n_chg_msg', { ping, name }), embeds: [e] };
}

// ─── Passage de surveillance ──────────────────────────────────────────────────
const running = new Set();
const lastLog = new Map();
const logOnce = (key, ...a) => { if (Date.now() - (lastLog.get(key) ?? 0) > 3600e3) { lastLog.set(key, Date.now()); console.error(...a); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const FETCH = {
  'tiktok-live': (account) => fetchTiktokLive(account),
  youtube: (account, list) => fetchYoutube(account, { live: list.some(a => a.notify?.live !== false) }),
  kick: (account) => fetchKick(account),
  tiktok: (account) => fetchTiktok(account),
};
const PLAN = { youtube: planYoutube, kick: planKick, tiktok: planTiktok, 'tiktok-live': planTiktokLive };
// Quelles alertes un passage concerne (ex. le passage « direct » TikTok ignore les alertes dont live ET offline sont coupés)
const WANTS = { 'tiktok-live': (a) => a.notify?.live !== false || !!a.notify?.offline };

/** Un passage pour une plateforme : une seule lecture par compte, même si plusieurs serveurs le suivent. */
export async function checkAlerts(client, platform) {
  if (running.has(platform)) return;
  running.add(platform);
  try {
    const base = platform.split('-')[0];
    const alerts = (await Alert.find({ platform: base }).catch(() => [])).filter(a => (WANTS[platform] ?? (() => true))(a));
    if (!alerts.length) return;
    const groups = new Map();
    for (const a of alerts) { if (!groups.has(a.account)) groups.set(a.account, []); groups.get(a.account).push(a); }

    for (const [account, list] of groups) {
      let snap;
      try { snap = await FETCH[platform](account, list); }
      catch (e) { logOnce(`${platform}:${account}`, `[Alertes] ${platform} ${account} : ${e.code ?? ''} ${e.message}`); await sleep(500); continue; }

      for (const alert of list) {
        try {
          const guild = client.guilds.cache.get(alert.guildId); if (!guild) continue;
          const ch = guild.channels.cache.get(alert.channelId); if (!ch) continue;
          const plan = await PLAN[platform](alert, snap);
          const T = await tFor(alert.guildId);
          let allSent = true;
          for (const m of plan.msgs) {
            try { await ch.send(buildMessage(alert, m, T)); }
            catch (e) { allSent = false; logOnce(`send:${alert.id}`, `[Alertes] envoi impossible (${platform} ${account}, salon ${alert.channelId}) : ${e.message}`); break; }
          }
          if (!allSent) continue;   // on ne mémorise pas : nouvelle tentative au prochain passage
          const set = {}; for (const [k, v] of Object.entries(plan.state)) set[`state.${k}`] = v;
          if (snap.name && snap.name !== alert.name && platform === 'kick') set.name = snap.name;
          await Alert.updateOne({ _id: alert._id }, { $set: set });
        } catch (e) { logOnce(`alert:${alert.id}`, `[Alertes] ${platform} ${account} :`, e.message); }
      }
      await sleep(platform === 'youtube' ? 1500 : platform.startsWith('tiktok') ? 1200 : 600);
    }
  } finally { running.delete(platform); }
}
