// src/utils/logEvents.js — liste UNIQUE des événements de journal (menu /config logs_events, état, vérifications).
// Règle : un événement n'est journalisé QUE si l'admin l'a activé (valeur === true). Rien n'est actif par défaut.
export const LOG_EVENTS = [
  ['messageDelete', '🗑️ Message Delete'], ['messageEdit', '✏️ Message Edit'], ['messageBulkDelete', '🗑️ Bulk Delete'],
  ['memberJoin', '👋 Member Join'], ['memberLeave', '🚪 Member Leave'], ['memberKick', '👟 Member Kick'],
  ['memberBan', '🔨 Ban'], ['memberUnban', '✅ Unban'], ['memberTimeout', '🔇 Timeout'], ['memberUntimeout', '🔊 Untimeout'],
  ['memberNick', '✏️ Nickname'], ['avatarChange', '🖼️ Avatar Changed'],
  ['roleGiven', '🎭 Role added'], ['roleRemoved', '🎭 Role removed'], ['roleCreate', '🎭 Role created'], ['roleDelete', '🎭 Role deleted'],
  ['channelCreate', '📁 Channel created'], ['channelDelete', '📁 Channel deleted'],
  ['inviteCreate', '📨 Invite created'], ['inviteDelete', '🗑️ Invite deleted'],
  ['webhookCreate', '🪝 Webhooks'], ['voiceUpdate', '🔊 Voice activity'], ['serverChanges', '⚙️ Server Changes'],
];
export const LOG_KEYS = LOG_EVENTS.map(([k]) => k);
/** true seulement si les journaux sont actifs, un salon est choisi ET l'événement a été activé explicitement. */
export const logEventOn = (cfg, key) => !!(cfg?.logs?.enabled && cfg.logs.channelId && cfg.logs.events?.[key] === true);
