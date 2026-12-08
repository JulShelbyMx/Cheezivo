// src/models/index.js
import mongoose from 'mongoose';

// ─── Server backups (/backup) ──────────────────────────────────────────────────
const backupSchema = new mongoose.Schema({
  guildId:   { type: String, required: true, index: true },
  backupId:  { type: String, required: true, unique: true },
  name:      { type: String, default: 'Backup' },
  createdBy: String,
  createdAt: { type: Date, default: Date.now },
  sizeBytes: Number,
  data:      { type: mongoose.Schema.Types.Mixed },   // { guild, roles[], channels[] }
});
export const Backup = mongoose.models.Backup ?? mongoose.model('Backup', backupSchema);

// ─── Guild Settings ────────────────────────────────────────────────────────────
const guildSchema = new mongoose.Schema({
  guildId:  { type: String, required: true, unique: true },
  prefix:   { type: String, default: '!' },
  language: { type: String, default: 'EN', enum: ['EN','FR','ES','DE','IT','PT'] },
  timezone: { type: String, default: 'UTC' },  // IANA timezone e.g. Europe/Paris

  // Welcome / Goodbye
  welcome: {
    enabled:       { type: Boolean, default: false },
    channelId:     String,
    message:       { type: String, default: 'Welcome {user} to **{server}**! 🎉 You are member #{memberCount}.' },
    embedEnabled:  { type: Boolean, default: true },
    embedColor:    { type: String, default: '#F5C542' },
    embedImage:    String,    // banner image URL
    dmMessage:     String,    // optional DM on join
    autoroles:     [String],
    autoroleDelay: { type: Number, default: 0 },
  },
  goodbye: {
    enabled:   { type: Boolean, default: false },
    channelId: String,
    message:   { type: String, default: '**{username}** has left **{server}**. Goodbye! 👋' },
    embedEnabled: { type: Boolean, default: false },
    embedColor:   { type: String, default: '#ED4245' },
  },

  // Automod
  automod: {
    enabled:     { type: Boolean, default: false },
    logChannelId: String,
    punishment:  { type: String, default: 'warn', enum: ['warn', 'mute', 'kick', 'ban'] },
    muteDuration: { type: Number, default: 10 }, // minutes
    antiSpam:    { enabled: { type: Boolean, default: false }, threshold: { type: Number, default: 5 }, interval: { type: Number, default: 5000 } },
    antiLinks:   { enabled: { type: Boolean, default: false }, whitelist: [String] },
    antiInvites: { enabled: { type: Boolean, default: false } },
    antiCaps:    { enabled: { type: Boolean, default: false }, threshold: { type: Number, default: 70 } },
    badWords:    { enabled: { type: Boolean, default: false }, words: [String] },
    immuneRoles:    [String],
    immuneChannels: [String],
  },

  // Anti-Raid
  antiraid: {
    enabled:     { type: Boolean, default: false },
    threshold:   { type: Number, default: 10 },
    interval:    { type: Number, default: 10000 },
    action:      { type: String, default: 'kick', enum: ['kick', 'ban', 'lockdown'] },
    logChannelId: String,
  },

  // Logs
  logs: {
    enabled:   { type: Boolean, default: false },
    channelId: String,
    optIn: { type: Boolean, default: false },   // true = migration « rien d'actif par défaut » appliquée
    events: {
      messageDelete     : { type: Boolean, default: false },
      messageEdit       : { type: Boolean, default: false },
      messageBulkDelete : { type: Boolean, default: false },
      memberJoin        : { type: Boolean, default: false },
      memberLeave       : { type: Boolean, default: false },
      memberKick        : { type: Boolean, default: false },
      memberBan         : { type: Boolean, default: false },
      memberUnban       : { type: Boolean, default: false },
      memberTimeout     : { type: Boolean, default: false },
      memberUntimeout   : { type: Boolean, default: false },
      memberNick        : { type: Boolean, default: false },
      avatarChange      : { type: Boolean, default: false },
      roleGiven         : { type: Boolean, default: false },
      roleRemoved       : { type: Boolean, default: false },
      roleCreate        : { type: Boolean, default: false },
      roleDelete        : { type: Boolean, default: false },
      channelCreate     : { type: Boolean, default: false },
      channelDelete     : { type: Boolean, default: false },
      inviteCreate      : { type: Boolean, default: false },
      inviteDelete      : { type: Boolean, default: false },
      webhookCreate     : { type: Boolean, default: false },
      voiceUpdate       : { type: Boolean, default: false },
      serverChanges     : { type: Boolean, default: false },
    },
  },

  // Levels
  levels: {
    enabled:   { type: Boolean, default: false },
    channelId: String,           // null = same channel as message
    multiplier: { type: Number, default: 1 },  // XP multiplier (1 = normal)
    ignoredChannels: [String],   // channels where XP is not awarded
    ignoredRoles:    [String],   // roles that don't earn XP
  },

  // Reaction Roles
  // (stored separately in ReactionRole collection)

  // Suggestions
  suggestions: {
    enabled:       { type: Boolean, default: false },
    channelId:     String,
    threadEnabled: { type: Boolean, default: true },
    dmResult:      { type: Boolean, default: true }, // DM submitter with result
  },

  // Polls channel (optional dedicated channel)
  polls: {
    channelId: String,
  },

  // Giveaways
  // (stored separately in Giveaway collection)

  // Embed Templates
  embedTemplates: [{
    name:      String,
    data:      mongoose.Schema.Types.Mixed,
    createdBy: String,
    createdAt: { type: Date, default: Date.now },
  }],

  // Auto Voice Channels
  autoChannels: [{
    triggerId:    String,
    categoryId:   String,
    nameTemplate: { type: String, default: "{user}'s Channel" },
    userLimit:    { type: Number, default: 0 },
  }],

  // Custom Commands
  customCommands: [{
    name:      String,
    response:  String,
    useEmbed:  { type: Boolean, default: false },
    color:     { type: String, default: '#5865F2' },
    createdBy: String,
    uses:      { type: Number, default: 0 },
  }],

  adminRoles: [String],
  birthdayChannelId: String,
  verification: { roleId: String, channelId: String, messageId: String },
  antialt: { enabled: { type: Boolean, default: false }, minDays: { type: Number, default: 7 }, action: { type: String, default: 'kick', enum: ['kick', 'ban'] } },
  autoresponders: [{ trigger: String, response: String, exact: { type: Boolean, default: false } }],
  serverSafe: { type: Boolean, default: false }, // owner-toggled: staff may use /youtube
  updatedAt: { type: Date, default: Date.now },
});

// ─── Member (warns only — no XP) ──────────────────────────────────────────────
const memberSchema = new mongoose.Schema({
  userId:  { type: String, required: true },
  guildId: { type: String, required: true },
  warns: [{
    id:          String,
    reason:      String,
    moderatorId: String,
    timestamp:   { type: Date, default: Date.now },
  }],
  stickyRoles: [String],
  xp:          { type: Number, default: 0 },
  level:       { type: Number, default: 0 },
  lastXpAt:    { type: Date, default: null },  // cooldown tracker
});
memberSchema.index({ userId: 1, guildId: 1 }, { unique: true });

// ─── Per-member profile: economy, reputation, AFK, birthday ───────────────────
const profileSchema = new mongoose.Schema({
  userId:  { type: String, required: true },
  guildId: { type: String, required: true },
  balance:   { type: Number, default: 0 },          // 🧀 cheese coins (virtual, no real value)
  lastDaily: Date, lastWeekly: Date, lastWork: Date,
  dailyStreak: { type: Number, default: 0 },
  rep:       { type: Number, default: 0 },
  lastRepAt: Date,
  afk: { reason: String, since: Date },
  birthday: { day: Number, month: Number, last: String },
});
profileSchema.index({ userId: 1, guildId: 1 }, { unique: true });
export const Profile = mongoose.models.Profile ?? mongoose.model('Profile', profileSchema);
export const getProfile = (userId, guildId) => Profile.findOneAndUpdate({ userId, guildId }, { $setOnInsert: { userId, guildId } }, { upsert: true, new: true });

// ─── Temp Actions (bans / mutes) ──────────────────────────────────────────────
const tempActionSchema = new mongoose.Schema({
  guildId:     String,
  userId:      String,
  type:        { type: String, enum: ['ban', 'mute', 'temprole'] },
  roleId:      String,
  expiresAt:   Date,
  reason:      String,
  moderatorId: String,
});

// ─── Reaction Roles ────────────────────────────────────────────────────────────
const reactionRoleSchema = new mongoose.Schema({
  guildId:       String,
  channelId:     String,
  messageId:     String,
  title:         String,
  description:   String,
  color:         { type: String, default: '#F5C542' },
  mode:          { type: String, default: 'multiple', enum: ['unique', 'multiple', 'toggle', 'temp'] },
  tempDuration:  Number,       // minutes
  interface:     { type: String, default: 'buttons', enum: ['buttons', 'dropdown', 'reactions'] },
  useSelect:     { type: Boolean, default: false }, // legacy
  requiredRoles: [String],
  blacklistRoles:[String],
  options: [{
    emoji:       String,
    label:       String,
    description: String,
    roleId:      String,
  }],
});

// ─── Giveaways ─────────────────────────────────────────────────────────────────
const giveawaySchema = new mongoose.Schema({
  guildId:      String,
  channelId:    String,
  messageId:    String,
  prize:        String,
  description:  String,
  winnersCount: { type: Number, default: 1 },
  endsAt:       Date,
  hostedBy:     String,
  participants: [String],
  ended:        { type: Boolean, default: false },
  winners:      [String],
  requiredRole: String,
  bonusEntries: [{ roleId: String, multiplier: Number }],
});

// ─── Temp Voice Channels ───────────────────────────────────────────────────────
const tempChannelSchema = new mongoose.Schema({
  guildId:   String,
  channelId: String,
  ownerId:   String,
  triggerId: String,
});

export const Guild       = mongoose.model('Guild',       guildSchema);
export const Member      = mongoose.model('Member',      memberSchema);
export const TempAction  = mongoose.model('TempAction',  tempActionSchema);
export const ReactionRole= mongoose.model('ReactionRole',reactionRoleSchema);
export const Giveaway    = mongoose.model('Giveaway',    giveawaySchema);
export const TempChannel = mongoose.model('TempChannel', tempChannelSchema);

// ─── Helpers ───────────────────────────────────────────────────────────────────
export async function getGuild(guildId) {
  return Guild.findOneAndUpdate(
    { guildId },
    { $setOnInsert: { guildId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}

export async function getMember(userId, guildId) {
  return Member.findOneAndUpdate(
    { userId, guildId },
    { $setOnInsert: { userId, guildId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}
// ─── Tickets ───────────────────────────────────────────────────────────────────
const ticketSchema = new mongoose.Schema({
  guildId:     String,
  channelId:   String,
  userId:      String,
  number:      Number,
  subject:     String,
  status:      { type: String, default: 'open', enum: ['open', 'closed'] },
  createdAt:   { type: Date, default: Date.now },
  closedAt:    Date,
  closedBy:    String,
});

// Ticket Config (per guild)
const ticketConfigSchema = new mongoose.Schema({
  guildId:       { type: String, required: true, unique: true },
  enabled:       { type: Boolean, default: false },
  categoryId:    String,          // category where ticket channels are created
  logChannelId:  String,
  supportRoles:  [String],        // roles that can see/manage tickets
  counter:       { type: Number, default: 0 },
  welcomeMessage: { type: String, default: 'Hello {user}! Please describe your issue and our team will assist you shortly.' },
});

// ─── Twitch Alerts ────────────────────────────────────────────────────────────
const twitchAlertSchema = new mongoose.Schema({
  guildId:      { type: String, required: true },
  channelId:    { type: String, required: true },
  twitchLogin:  { type: String, required: true },  // streamer username (lowercase)
  pingUserId:   String,                             // user to ping on events
  pingRoleId:   String,                             // OU un rôle à mentionner (id du serveur = @everyone)
  // Quels messages envoyer (la mise en live est toujours envoyée). Les alertes créées avant /alertes gardent leur comportement d'origine (true).
  notifyOffline: { type: Boolean, default: true },  // « le live est terminé »
  notifyChanges: { type: Boolean, default: true },  // changement de titre / catégorie
  // Last known state (to detect changes)
  lastOnline:   { type: Boolean, default: false },
  lastTitle:    { type: String,  default: '' },
  lastGameName: { type: String,  default: '' },
  lastStreamId: { type: String,  default: '' },
  // VOD alerts
  vodAlerts:    { type: Boolean, default: false },
  lastVodId:    { type: String,  default: null  },
  // Enregistrement automatique du live + upload Mega
  recordEnabled: { type: Boolean, default: false },
  // Live pour lequel l'utilisateur a demandé « ne pas enregistrer » (/alertes skip-record) : id du live Twitch
  recordSkipStreamId: { type: String, default: '' },
});
twitchAlertSchema.index({ guildId: 1, twitchLogin: 1 }, { unique: true });
export const TwitchAlert = mongoose.model('TwitchAlert', twitchAlertSchema);

// ─── Alertes YouTube / Kick / TikTok (Twitch garde son modèle ci-dessus : l'enregistreur en dépend) ───
const alertSchema = new mongoose.Schema({
  guildId:    { type: String, required: true },
  platform:   { type: String, required: true, enum: ['youtube', 'kick', 'tiktok'] },
  account:    { type: String, required: true },   // youtube : id de chaîne (UC…) · kick / tiktok : pseudo en minuscules
  name:       { type: String, default: '' },      // nom affiché
  url:        { type: String, default: '' },
  channelId:  { type: String, required: true },
  pingUserId: String,
  pingRoleId: String,
  notify: {
    live:    { type: Boolean, default: true },    // youtube : lives (kick : toujours)
    offline: { type: Boolean, default: false },   // kick : « live terminé »
    changes: { type: Boolean, default: false },   // kick : titre / catégorie
    videos:  { type: Boolean, default: true },    // youtube : vidéos
    shorts:  { type: Boolean, default: true },    // youtube : shorts
  },
  state: {
    live:     { type: Boolean, default: false },
    title:    { type: String,  default: '' },
    category: { type: String,  default: '' },
    streamId: { type: String,  default: '' },
    seen:     { type: [String], default: [] },    // ids déjà annoncés (vidéos / posts)
  },
  createdAt: { type: Date, default: Date.now },
});
alertSchema.index({ guildId: 1, platform: 1, account: 1 }, { unique: true });
export const Alert = mongoose.model('Alert', alertSchema);

export const Ticket       = mongoose.model('Ticket',       ticketSchema);
export const TicketConfig = mongoose.model('TicketConfig', ticketConfigSchema);

export async function getTicketConfig(guildId) {
  return TicketConfig.findOneAndUpdate(
    { guildId },
    { $setOnInsert: { guildId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}

// ─── Reminders ────────────────────────────────────────────────────────────────
export { Reminder, ReminderEmbedTemplate } from './reminder.js';
