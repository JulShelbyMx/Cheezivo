// src/utils/defaults.js — textes par défaut enregistrés en base en ANGLAIS à la création de la config.
// Tant que l'admin n'a pas écrit son propre texte, on affiche / envoie la version dans la langue du serveur.
import { PHRASES } from '../locales/phrases/index.js';

export const DEFAULTS_EN = {
  welcome: 'Welcome {user} to **{server}**! 🎉 You are member #{memberCount}.',
  goodbye: '**{username}** has left **{server}**. Goodbye! 👋',
  ticketWelcome: 'Hello {user}! Please describe your issue and our team will assist you shortly.',
  tempVoice: "{user}'s Channel",
};

/** Texte par défaut dans la langue `lang` (retombe sur l'anglais si pas de traduction). */
export const defaultText = (key, lang) => PHRASES[lang]?.[DEFAULTS_EN[key]] ?? DEFAULTS_EN[key];

/** `stored` = texte de la base. Si vide ou égal au défaut anglais → défaut traduit ; sinon le texte de l'admin tel quel. */
export const localizeDefault = (stored, key, lang) => (!stored || stored === DEFAULTS_EN[key] ? defaultText(key, lang) : stored);
