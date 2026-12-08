// src/utils/lang.js — resolve the language of a server / interaction.
import { getGuild } from '../models/index.js';
import { t as rawT } from '../locales/index.js';

const cache = new Map(); // guildId -> { lang, at }
const TTL = 30_000;

export function setCachedLang(guildId, lang) { cache.set(guildId, { lang, at: Date.now() }); }

export async function langOfGuild(guildId) {
  if (!guildId) return 'EN';
  const hit = cache.get(guildId);
  if (hit && Date.now() - hit.at < TTL) return hit.lang;
  let lang = 'EN';
  try { lang = (await getGuild(guildId)).language ?? 'EN'; } catch { /* db down → English */ }
  cache.set(guildId, { lang, at: Date.now() });
  return lang;
}

export const langOf = (interaction) => langOfGuild(interaction.guildId);

/** Returns a translator bound to the interaction's server language: `const T = await tFor(interaction); T('key', {vars})`. */
export async function tFor(interactionOrGuildId) {
  const gid = typeof interactionOrGuildId === 'string' ? interactionOrGuildId : interactionOrGuildId?.guildId;
  const lang = await langOfGuild(gid);
  const T = (key, vars = {}) => rawT(key, lang, vars);
  T.lang = lang;
  return T;
}

// ─── Localizable messages ────────────────────────────────────────────────────
// Handlers (which run without an interaction) return reasons as tokens (key + JSON vars) inside
// plain strings, so they can be concatenated freely; the command resolves them in the server
// language with resolveMsg(text, T).
export const M = (key, vars = {}) => `\u0001${key}\u0002${JSON.stringify(vars)}\u0003`;
export function resolveMsg(text, T) {
  if (text == null) return text;
  return String(text).replace(/\u0001(\w+)\u0002(.*?)\u0003/gs, (_, key, json) => {
    let vars = {};
    try { vars = JSON.parse(json); } catch { /* keep empty */ }
    for (const k of Object.keys(vars)) if (typeof vars[k] === 'string') vars[k] = resolveMsg(vars[k], T);
    return T(key, vars);
  });
}

// ─── Per-request language (AsyncLocalStorage) + phrase translator ─────────────
// `tr('English template with {0} placeholders', arg0, arg1…)` returns the text in the language of
// the server the current command/event belongs to. English is the source text: if there is no
// translation for a phrase, English is shown. Phrase tables live in src/locales/phrases/*.js.
import { AsyncLocalStorage } from 'node:async_hooks';
import { PHRASES } from '../locales/phrases/index.js';

const als = new AsyncLocalStorage();

/** Run `fn` with the given server language as the ambient language. */
export function runWithLang(lang, fn) { return als.run({ lang: lang ?? 'EN' }, fn); }
/** Resolve a guild's language, then run `fn` inside it. */
export async function runInGuildLang(guildId, fn) { return runWithLang(await langOfGuild(guildId), fn); }
/** Switch the ambient language of the CURRENT async flow (for loops over several servers). */
export async function enterGuildLang(guildId) { als.enterWith({ lang: await langOfGuild(guildId) }); }
export function guildIdOf(args) {
  for (const a of args) {
    if (!a || typeof a !== 'object') continue;
    const id = a.guildId ?? a.guild?.id ?? (a.ownerId && a.id ? a.id : null) ?? a.first?.()?.guildId;
    if (id) return id;
  }
  return null;
}
export const currentLang = () => als.getStore()?.lang ?? 'EN';

const fill = (s, args) => s.replace(/\{(\d+)\}/g, (m, i) => (args[+i] === undefined ? m : String(args[+i])));

export function tr(template, ...args) {
  const lang = currentLang();
  const hit = lang === 'EN' ? null : PHRASES[lang]?.[template];
  return fill(hit ?? template, args);
}
