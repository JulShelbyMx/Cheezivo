// src/index.js
import 'dotenv/config';
import { Client, GatewayIntentBits, Partials, Collection } from 'discord.js';
import mongoose from 'mongoose';
import { readdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import cron from 'node-cron';
import { langOfGuild, runWithLang, guildIdOf } from './utils/lang.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Anti-crash global ────────────────────────────────────────────────────────
process.on('uncaughtException',  err  => console.error('[CRASH PREVENTED] uncaughtException:', err));
process.on('unhandledRejection', err  => console.error('[CRASH PREVENTED] unhandledRejection:', err));

// ─── Client (lean pour économiser la RAM) ─────────────────────────────────────
export const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildInvites,
    GatewayIntentBits.GuildWebhooks,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.GuildMember, Partials.User],
  // Nettoie le cache des messages toutes les 5 min pour libérer la RAM
  sweepers: {
    messages: { interval: 300, lifetime: 600 },
  },
});

client.commands   = new Collection();
client.prefixCmds = new Collection();

// ─── Load commands ─────────────────────────────────────────────────────────────
async function loadCommands() {
  const folders = readdirSync(join(__dirname, 'commands'));
  for (const folder of folders) {
    const files = readdirSync(join(__dirname, 'commands', folder)).filter(f => f.endsWith('.js'));
    for (const file of files) {
      const mod = await import(pathToFileURL(join(__dirname, 'commands', folder, file)).href);
      for (const key of Object.keys(mod)) {
        const cmd = mod[key];
        if (!cmd?.data) continue;
        client.commands.set(cmd.data.name, cmd);
        if (cmd.prefixExecute) client.prefixCmds.set(cmd.data.name, cmd);
      }
    }
  }
  console.log(`✅ ${client.commands.size} commands loaded.`);
}

// ─── Load events ───────────────────────────────────────────────────────────────
async function loadEvents() {
  const files = readdirSync(join(__dirname, 'events')).filter(f => f.endsWith('.js'));
  for (const file of files) {
    const mod = await import(pathToFileURL(join(__dirname, 'events', file)).href);
    const events = Array.isArray(mod.default) ? mod.default : [mod.default].filter(Boolean);
    for (const ev of events) {
      if (!ev?.name) continue;
      // Every event runs in the language of the server it belongs to (see utils/lang.js)
      const run = (...args) => langOfGuild(guildIdOf(args))
        .then(lang => runWithLang(lang, () => ev.execute(...args, client)))
        .catch(e => console.error(`[Event ${ev.name}]`, e));
      if (ev.once) client.once(ev.name, run);
      else         client.on(ev.name,   run);
    }
  }
  console.log(`✅ ${files.length} event files loaded.`);
}

// ─── Scheduler ─────────────────────────────────────────────────────────────────
/** Une seule fois par serveur : les événements de journal étaient actifs « par défaut » ; ils passent tous à OFF (activation explicite). */
async function migrateLogsOptIn() {
  const { Guild } = await import('./models/index.js');
  const { LOG_KEYS } = await import('./utils/logEvents.js');
  const off = Object.fromEntries(LOG_KEYS.map(k => [`logs.events.${k}`, false]));
  const r = await Guild.updateMany({ 'logs.optIn': { $ne: true } }, { $set: { ...off, 'logs.optIn': true } });
  if (r.modifiedCount) console.log(`[Logs] ${r.modifiedCount} serveur(s) : événements de journal remis à « désactivé » (activation explicite via /config logs_events).`);
}

async function startScheduler() {
  const { checkTempActions, checkGiveaways, checkReminders, checkBirthdays } = await import('./handlers/scheduler.js');
  const { checkTwitchAlerts } = await import('./handlers/twitch.js');
  const { cleanupOrphanedRecordings, storageMaintenance } = await import('./handlers/recorder.js');

  cleanupOrphanedRecordings().catch(e => console.error('[Recorder] Startup cleanup failed:', e.message));

  cron.schedule('*/30 * * * * *', () => checkTempActions(client).catch(() => {}));
  cron.schedule('*/30 * * * * *', () => checkTwitchAlerts(client).catch(() => {}));
  // Alertes Kick (toutes les minutes), YouTube (toutes les 5 min : flux RSS + page live), TikTok (toutes les 10 min : yt-dlp, lourd)
  import('./handlers/alerts.js').then(({ checkAlerts }) => {
    cron.schedule('* * * * *',      () => checkAlerts(client, 'kick').catch(() => {}));
    cron.schedule('*/5 * * * *',    () => checkAlerts(client, 'youtube').catch(() => {}));
    cron.schedule('*/10 * * * *',   () => checkAlerts(client, 'tiktok').catch(() => {}));
    cron.schedule('*/3 * * * *',    () => checkAlerts(client, 'tiktok-live').catch(() => {}));   // direct TikTok : toutes les 3 min
  }).catch(e => console.error('[Alertes] Cannot start:', e.message));
  cron.schedule('*/30 * * * * *', () => checkReminders(client).catch(() => {}));
  cron.schedule('* * * * *',      () => checkGiveaways(client).catch(() => {}));
  cron.schedule('5 * * * *',      () => checkBirthdays(client).catch(() => {}));
  // Rétention + surveillance du disque : garantit qu'on ne dépasse jamais le
  // quota de stockage, même pendant un live de 12 h.
  cron.schedule('*/15 * * * *',   () => { try { storageMaintenance(client); } catch (e) { console.error('[Storage] Maintenance :', e.message); } });
  // Rappel (message privé) quand l'accès Google/YouTube du mode « Test » approche de ses 7 jours
  import('./handlers/youtubeUpload.js').then(async (m) => {
    const { OWNER_ID } = await import('./utils/permissions.js');
    cron.schedule('10 * * * *', () => m.checkYoutubeTokenReminder(client, OWNER_ID).catch(() => {}));
  }).catch(() => {});
  // Liens de téléchargement directs (/files) : écoute seulement sur 127.0.0.1, derrière Caddy (HTTPS)
  import('./handlers/fileServer.js')
    .then(m => m.startFileServer())
    .catch(e => console.error('[Files] Cannot start:', e.message));
  console.log('✅ Scheduler started.');
}

// ─── Auto-reconnect Discord ────────────────────────────────────────────────────
function setupReconnect() {
  client.on('disconnect', () => {
    console.warn('⚠️  Discord disconnected — reconnecting...');
    setTimeout(() => client.login(process.env.DISCORD_TOKEN).catch(console.error), 5000);
  });

  client.on('error', err => {
    console.error('⚠️  Discord client error:', err.message);
  });

  client.on('shardError', err => {
    console.error('⚠️  WebSocket error:', err.message);
  });
}

// ─── Deploy (uniquement si DEPLOY=true dans .env) ──────────────────────────────
async function deployCommands() {
  const { REST, Routes } = await import('discord.js');
  const commands = [];
  const folders = readdirSync(join(__dirname, 'commands'));
  for (const folder of folders) {
    const files = readdirSync(join(__dirname, 'commands', folder)).filter(f => f.endsWith('.js'));
    for (const file of files) {
      const mod = await import(pathToFileURL(join(__dirname, 'commands', folder, file)).href);
      for (const key of Object.keys(mod)) {
        if (mod[key]?.data) commands.push(mod[key].data.toJSON());
      }
    }
  }
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  try {
    if (process.env.GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID), { body: commands });
    } else {
      await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: commands });
    }
    console.log(`✅ ${commands.length} slash commands deployed.`);
  } catch (e) {
    console.error('❌ Deploy failed:', e.message);
  }
}

// ─── Boot ──────────────────────────────────────────────────────────────────────
async function main() {
  await mongoose.connect(process.env.MONGODB_URI, {
    maxPoolSize: 3,
    serverSelectionTimeoutMS: 10000,
  }).catch(e => { console.error('❌ MongoDB failed:', e.message); process.exit(1); });
  console.log('✅ MongoDB connected.');
  import('./handlers/remoteStorage.js').then(m => m.startAsusMonitor()).catch(() => {});
  await migrateLogsOptIn().catch(e => console.error('[Logs] Migration impossible :', e.message));

  if (process.env.DEPLOY === 'true') {
    await deployCommands();
    console.log('ℹ️  Remove DEPLOY=true from the .env so commands are not redeployed at the next start.');
  }

  await loadCommands();
  await loadEvents();
  await startScheduler();
  setupReconnect();

  await client.login(process.env.DISCORD_TOKEN).catch(e => {
    console.error('❌ Login failed:', e.message);
    process.exit(1);
  });
}

main();
