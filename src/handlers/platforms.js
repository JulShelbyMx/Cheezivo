// src/handlers/platforms.js — lecture (gratuite, sans compte développeur) de YouTube, Kick et TikTok pour /alertes.
//
//   YouTube : flux RSS officiel de la chaîne (vidéos + Shorts) + lecture de la page /live pour détecter un direct.
//   Kick    : API officielle si KICK_CLIENT_ID / KICK_CLIENT_SECRET sont renseignés, sinon l'API publique du site.
//   TikTok  : yt-dlp (déjà installé pour /youtube) — la plateforme la plus fragile, TikTok bloque souvent les serveurs.
//
// Aucune de ces sources n'est une API « garantie » : chaque lecture lève une PlatformError claire si elle échoue,
// et /alertes add refuse de créer une alerte qu'il ne sait pas lire (rien n'est « faussement actif »).
import { spawn } from 'node:child_process';

export class PlatformError extends Error {
  constructor(code, message) { super(message); this.name = 'PlatformError'; this.code = code; }   // not_found | private | blocked | unreachable | bad_input | parse | tools
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const YT_HEADERS = { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Cookie: 'SOCS=CAI; CONSENT=YES+1' };   // évite la page de consentement européenne

async function http(url, { headers = {}, timeout = 15_000, method = 'GET', body, redirect = 'follow' } = {}) {
  try { return await fetch(url, { method, headers, body, redirect, signal: AbortSignal.timeout(timeout) }); }
  catch (e) { throw new PlatformError('unreachable', `${new URL(url).host}: ${e.cause?.code ?? e.name ?? e.message}`); }
}

const decode = (s = '') => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');

// ═══════════════════════════ YouTube ═════════════════════════════════════════
const UC = /UC[\w-]{22}/;

/** Texte saisi par l'admin → { channelId } | { path } (à résoudre en ouvrant la page) | null. */
export function parseYoutubeInput(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  if (new RegExp(`^${UC.source}$`).test(s)) return { channelId: s };
  const m = new RegExp(`youtube\\.com/channel/(${UC.source})`, 'i').exec(s); if (m) return { channelId: m[1] };
  const h = /(?:youtube\.com\/)?(@[\w.\-]{3,30})/i.exec(s); if (h) return { path: `/${h[1]}` };
  const o = /youtube\.com\/((?:c|user)\/[\w.\-%]+)/i.exec(s); if (o) return { path: `/${o[1]}` };
  return null;
}

export function parseYoutubeChannelPage(html) {
  const id = new RegExp(`<link rel="canonical" href="https://www\\.youtube\\.com/channel/(${UC.source})"`).exec(html)?.[1]
    ?? new RegExp(`"externalId":"(${UC.source})"`).exec(html)?.[1]
    ?? new RegExp(`<meta itemprop="(?:channelId|identifier)" content="(${UC.source})"`).exec(html)?.[1];
  const name = /<meta property="og:title" content="([^"]*)"/.exec(html)?.[1];
  return id ? { channelId: id, name: name ? decode(name) : '' } : null;
}

export async function resolveYoutube(input) {
  const p = parseYoutubeInput(input);
  if (!p) throw new PlatformError('bad_input', 'Not a YouTube channel');
  let channelId = p.channelId, name = '';
  if (!channelId) {
    const res = await http(`https://www.youtube.com${p.path}`, { headers: YT_HEADERS });
    if (res.status === 404) throw new PlatformError('not_found', 'YouTube channel not found');
    if (!res.ok) throw new PlatformError('unreachable', `youtube.com: HTTP ${res.status}`);
    const r = parseYoutubeChannelPage(await res.text());
    if (!r) throw new PlatformError('parse', 'Could not read the channel id from the page');
    ({ channelId, name } = r);
  }
  const feed = await fetchYoutube(channelId, { live: false });   // valide que le flux existe
  return { account: channelId, name: feed.name || name || channelId, url: `https://www.youtube.com/channel/${channelId}`, snapshot: feed };
}

export function parseYoutubeFeed(xml) {
  const head = xml.split('<entry>')[0];
  const name = decode(/<name>([^<]*)<\/name>/.exec(head)?.[1] ?? '');
  const items = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const e = m[1], id = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(e)?.[1];
    if (!id) continue;
    const link = /<link rel="alternate" href="([^"]+)"/.exec(e)?.[1] ?? `https://www.youtube.com/watch?v=${id}`;
    items.push({ id, title: decode(/<title>([^<]*)<\/title>/.exec(e)?.[1] ?? ''), url: link, short: /\/shorts\//.test(link),
      published: Date.parse(/<published>([^<]+)<\/published>/.exec(e)?.[1] ?? '') || 0, thumb: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, author: decode(/<name>([^<]*)<\/name>/.exec(e)?.[1] ?? name) });
  }
  return { name, items };
}

/** Page https://www.youtube.com/channel/UC…/live : direct en cours si la page « watch » annonce isLiveNow. */
export function parseYoutubeLivePage(html) {
  const id = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/.exec(html)?.[1];
  if (!id || !(/"isLiveNow":true/.test(html) || /"isLive":true/.test(html))) return null;
  const title = /<meta name="title" content="([^"]*)"/.exec(html)?.[1] ?? /<title>([^<]*)<\/title>/.exec(html)?.[1] ?? '';
  return { id, title: decode(title).replace(/ - YouTube$/, ''), url: `https://www.youtube.com/watch?v=${id}`, thumb: `https://i.ytimg.com/vi/${id}/maxresdefault_live.jpg` };
}

/** Un « nouvel élément » dont le lien est /watch peut être un Short : youtube.com/shorts/ID répond 200 pour un Short, 303 sinon. */
export async function isYoutubeShort(id) {
  try { const r = await http(`https://www.youtube.com/shorts/${id}`, { headers: YT_HEADERS, method: 'HEAD', redirect: 'manual', timeout: 8000 }); return r.status === 200; }
  catch { return false; }
}

export async function fetchYoutube(channelId, { live = true } = {}) {
  const res = await http(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`, { headers: { 'User-Agent': UA } });
  if (res.status === 404) throw new PlatformError('not_found', 'YouTube channel not found');
  if (!res.ok) throw new PlatformError('unreachable', `youtube.com feed: HTTP ${res.status}`);
  const out = parseYoutubeFeed(await res.text());
  out.live = null;
  if (live) {
    try { const r = await http(`https://www.youtube.com/channel/${channelId}/live`, { headers: YT_HEADERS, timeout: 20_000 }); if (r.ok) out.live = parseYoutubeLivePage(await r.text()); out.liveChecked = r.ok; }
    catch { out.liveChecked = false; }
  }
  return out;
}

// ═══════════════════════════ Kick ════════════════════════════════════════════
let kickToken = { v: null, exp: 0 };
async function kickAppToken() {
  if (kickToken.v && Date.now() < kickToken.exp) return kickToken.v;
  const res = await http('https://id.kick.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: process.env.KICK_CLIENT_ID, client_secret: process.env.KICK_CLIENT_SECRET }) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) throw new PlatformError('blocked', `Kick auth refused (HTTP ${res.status}) — check KICK_CLIENT_ID / KICK_CLIENT_SECRET`);
  kickToken = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60_000 };
  return kickToken.v;
}

export function parseKickOfficial(j, slug) {
  const c = j?.data?.[0]; if (!c) return null;
  const st = c.stream ?? {};
  return { name: c.slug ?? slug, avatar: null, live: !!st.is_live, title: c.stream_title ?? '', category: c.category?.name ?? '', viewers: st.viewer_count ?? 0,
    thumb: st.thumbnail || c.banner_picture || null, streamId: st.is_live ? String(st.start_time ?? 'live') : '', url: `https://kick.com/${c.slug ?? slug}`, titleKnown: true };
}
export function parseKickPublic(j, slug) {
  if (!j || typeof j !== 'object' || !j.slug && !j.user) return null;
  const ls = j.livestream ?? null;
  return { name: j.user?.username ?? j.slug ?? slug, avatar: j.user?.profile_pic ?? null, live: !!ls, title: ls?.session_title ?? '', category: ls?.categories?.[0]?.name ?? '',
    viewers: ls?.viewer_count ?? 0, thumb: ls?.thumbnail?.url ?? null, streamId: ls ? String(ls.id ?? 'live') : '', url: `https://kick.com/${j.slug ?? slug}`, titleKnown: !!ls };
}

export async function fetchKick(slug) {
  slug = String(slug).toLowerCase().trim();
  if (!/^[a-z0-9_\-]{2,25}$/.test(slug)) throw new PlatformError('bad_input', 'Invalid Kick username');
  if (process.env.KICK_CLIENT_ID && process.env.KICK_CLIENT_SECRET) {
    const token = await kickAppToken();
    const res = await http(`https://api.kick.com/public/v1/channels?slug=${encodeURIComponent(slug)}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
    if (res.status === 401) { kickToken = { v: null, exp: 0 }; throw new PlatformError('blocked', 'Kick API: token refused'); }
    if (!res.ok) throw new PlatformError('unreachable', `Kick API: HTTP ${res.status}`);
    const r = parseKickOfficial(await res.json().catch(() => null), slug);
    if (!r) throw new PlatformError('not_found', 'Kick channel not found');
    return r;
  }
  const res = await http(`https://kick.com/api/v2/channels/${encodeURIComponent(slug)}`, { headers: { 'User-Agent': UA, Accept: 'application/json', Referer: 'https://kick.com/' } });
  if (res.status === 404) throw new PlatformError('not_found', 'Kick channel not found');
  if (res.status === 403 || res.status === 429 || res.status === 503) throw new PlatformError('blocked', `Kick blocked the request (HTTP ${res.status}) — create a free Kick app and set KICK_CLIENT_ID / KICK_CLIENT_SECRET`);
  if (!res.ok) throw new PlatformError('unreachable', `kick.com: HTTP ${res.status}`);
  const r = parseKickPublic(await res.json().catch(() => null), slug);
  if (!r) throw new PlatformError('parse', 'Unexpected answer from Kick');
  return r;
}

// ═══════════════════════════ TikTok ══════════════════════════════════════════
/** Un id TikTok est un « snowflake » : les 32 bits de poids fort sont la date de publication (secondes). */
export const tiktokIdTime = (id) => { try { return Number(BigInt(id) >> 32n) * 1000; } catch { return 0; } };

export function parseTiktokFlat(j, user) {
  const entries = Array.isArray(j?.entries) ? j.entries : [];
  const items = entries.filter(e => e?.id && /^\d{15,}$/.test(String(e.id))).map(e => ({
    id: String(e.id), title: String(e.title ?? e.description ?? '').trim(), url: `https://www.tiktok.com/@${user}/video/${e.id}`,
    published: tiktokIdTime(String(e.id)), thumb: e.thumbnails?.[0]?.url ?? e.thumbnail ?? null }));
  items.sort((a, b) => b.published - a.published);
  return { name: j?.uploader ?? j?.channel ?? j?.title ?? user, items };
}

function runYtDlp(args, timeout = 70_000) {
  return new Promise((resolve, reject) => {
    let out = '', err = '', done = false;
    const p = spawn('yt-dlp', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = setTimeout(() => { if (!done) { done = true; p.kill('SIGKILL'); reject(new PlatformError('unreachable', 'yt-dlp: timeout')); } }, timeout);
    p.stdout.on('data', d => { out += d; if (out.length > 5_000_000) p.kill('SIGKILL'); });
    p.stderr.on('data', d => { err += d; if (err.length > 20_000) err = err.slice(-10_000); });
    p.on('error', (e) => { clearTimeout(kill); if (!done) { done = true; reject(new PlatformError('tools', e.code === 'ENOENT' ? 'yt-dlp is not installed' : e.message)); } });
    p.on('close', (code) => { clearTimeout(kill); if (done) return; done = true; code === 0 ? resolve(out) : reject(new PlatformError(/private/i.test(err) ? 'private' : /not currently live|isn.t currently live|is not live|currently offline|not live/i.test(err) ? 'notlive' : /does not have any videos/i.test(err) ? 'empty' : /not exist|not found|Unable to find|404/i.test(err) ? 'not_found' : /block|captcha|403|429|login/i.test(err) ? 'blocked' : 'unreachable', (err.trim().split('\n').pop() || `yt-dlp exit ${code}`).slice(0, 200))); });
  });
}

export async function fetchTiktok(user) {
  user = String(user).replace(/^@/, '').toLowerCase().trim();
  if (!/^[a-z0-9_.]{2,24}$/.test(user)) throw new PlatformError('bad_input', 'Invalid TikTok username');
  let out;
  try { out = await runYtDlp(['--flat-playlist', '--dump-single-json', '--playlist-end', '8', '--no-warnings', '--socket-timeout', '20', `https://www.tiktok.com/@${user}`]); }
  catch (e) {
    // Compte public qui n'a encore rien posté : ce n'est PAS une erreur, l'alerte démarre et préviendra au premier post.
    if (e.code === 'empty') return { name: user, items: [], user, url: `https://www.tiktok.com/@${user}` };
    throw e;
  }
  let j; try { j = JSON.parse(out); } catch { throw new PlatformError('parse', 'Unexpected yt-dlp output'); }
  const r = parseTiktokFlat(j, user);
  return { ...r, user, url: `https://www.tiktok.com/@${user}` };
}

// Direct TikTok — deux méthodes indépendantes, le direct est détecté si L'UNE des deux le voit :
//   1. yt-dlp sur https://www.tiktok.com/@user/live (succès = en direct ; « not currently live » = hors ligne) ;
//   2. la page profil : TikTok y met un « roomId » non nul quand le compte est en direct.
const ytLiveInfo = (j, user, url) => ({ live: true, user, url, name: j.uploader ?? j.channel ?? user, title: String(j.title ?? j.description ?? '').trim(), thumb: j.thumbnail ?? null,
  viewers: j.concurrent_view_count ?? j.view_count ?? 0, streamId: String(j.id ?? j.display_id ?? 'live'), via: 'yt-dlp' });

/** Page profil (HTML) → { live, roomId, name, title } ou null si le format n'est pas reconnu. */
export function parseTiktokProfileHtml(html, user) {
  let data;
  const u = /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
  const sg = /<script id="SIGI_STATE"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1];
  try { data = JSON.parse(u ?? sg ?? ''); } catch { return null; }
  const scope = data['__DEFAULT_SCOPE__'] ?? {};
  const ui = scope['webapp.user-detail']?.userInfo?.user ?? data.UserModule?.users?.[user] ?? Object.values(data.UserModule?.users ?? {})[0] ?? null;
  const lr = data.LiveRoom?.liveRoomUserInfo ?? null;
  const roomId = String(ui?.roomId ?? lr?.user?.roomId ?? '');
  if (!ui && !lr) return null;
  const live = !!roomId && roomId !== '0' && roomId !== 'undefined';
  return { live, roomId: live ? roomId : '', name: ui?.nickname ?? lr?.user?.nickname ?? user, title: lr?.liveRoom?.title ?? '' };
}

export async function probeTiktokLiveHtml(user) {
  const res = await http(`https://www.tiktok.com/@${user}`, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', Accept: 'text/html' }, timeout: 20_000 });
  if (res.status === 404) throw new PlatformError('not_found', 'TikTok account not found');
  if (!res.ok) throw new PlatformError(res.status === 403 || res.status === 429 ? 'blocked' : 'unreachable', `tiktok.com: HTTP ${res.status}`);
  const r = parseTiktokProfileHtml(await res.text(), user);
  if (!r) throw new PlatformError('parse', 'TikTok page not readable (captcha or new format)');
  return r;
}

export async function fetchTiktokLive(user) {
  user = String(user).replace(/^@/, '').toLowerCase().trim();
  if (!/^[a-z0-9_.]{2,24}$/.test(user)) throw new PlatformError('bad_input', 'Invalid TikTok username');
  const url = `https://www.tiktok.com/@${user}/live`;
  let yt = null, ytErr = null;
  try {
    const out = await runYtDlp(['--dump-json', '--no-download', '--no-playlist', '--no-warnings', '--socket-timeout', '20', url]);
    try { yt = ytLiveInfo(JSON.parse(out.trim().split('\n')[0]), user, url); } catch { ytErr = new PlatformError('parse', 'Unexpected yt-dlp output'); }
  } catch (e) { if (e.code === 'notlive') yt = { live: false, user, url }; else ytErr = e; }
  if (yt?.live) return yt;

  // Deuxième avis : la page profil (rattrape un yt-dlp trop ancien ou en échec)
  let probe = null, probeErr = null;
  try { probe = await probeTiktokLiveHtml(user); } catch (e) { probeErr = e; }
  if (probe?.live) return { live: true, user, url, name: probe.name || user, title: probe.title, thumb: null, viewers: 0, streamId: probe.roomId, via: 'page' };
  if (yt || probe) return { live: false, user, url };          // au moins une méthode a répondu clairement « pas en direct »
  throw ytErr ?? probeErr;
}

/** Pour `deploy/tiktok-diag.mjs` : montre ce que chaque méthode voit réellement. */
export async function diagnoseTiktokLive(user) {
  user = String(user).replace(/^@/, '').toLowerCase().trim();
  const out = { user };
  try { const o = await runYtDlp(['--dump-json', '--no-download', '--no-playlist', '--no-warnings', '--socket-timeout', '20', `https://www.tiktok.com/@${user}/live`]); out.ytdlp = { ok: true, live: true, sample: o.slice(0, 300) }; }
  catch (e) { out.ytdlp = { ok: e.code === 'notlive', live: false, code: e.code, message: e.message }; }
  try { out.page = await probeTiktokLiveHtml(user); } catch (e) { out.page = { error: e.code, message: e.message }; }
  return out;
}

/** Texte de l'URL / pseudo saisi → pseudo TikTok / Kick propre. */
export const cleanHandle = (input, host) => String(input ?? '').trim().replace(new RegExp(`^https?://(www\\.)?${host.replace('.', '\\.')}/`, 'i'), '').split(/[/?#]/)[0].replace(/^@/, '').toLowerCase();
