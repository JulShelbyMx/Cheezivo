// src/events/interactionCreate.js
import { err } from '../utils/index.js';
import { checkCommandAccess } from '../utils/permissions.js';
import { tFor } from '../utils/lang.js';
import { handleRRInteraction } from '../handlers/reactionRoles.js';
import { tr } from '../utils/lang.js';

export default {
  name: 'interactionCreate',
  async execute(interaction) {
    // (the event dispatcher already runs us inside the server's language)

    // ─── Slash Commands ──────────────────────────────────────────────────────
    if (interaction.isChatInputCommand()) {
      const cmd = interaction.client.commands.get(interaction.commandName);
      if (!cmd) return;
      try {
        const denied = await checkCommandAccess(interaction);
        if (denied) {
          const T = await tFor(interaction);
          const key = denied === 'owner_only' && ['youtube'].includes(interaction.commandName) ? 'perm_owner_only_safe' : `perm_${denied}`;
          return interaction.reply({ embeds: [err(T(key))], ephemeral: true });
        }
        await cmd.execute(interaction);
      } catch (e) {
        console.error(`[CMD ERROR] /${interaction.commandName}:`, e);
        const T = await tFor(interaction).catch(() => null);
        const payload = { embeds: [err(T ? T('err_internal') : tr('An internal error occurred.'))], ephemeral: true };
        if (interaction.replied || interaction.deferred) interaction.followUp(payload).catch(() => {});
        else interaction.reply(payload).catch(() => {});
      }
      return;
    }

    // ─── Autocomplete ────────────────────────────────────────────────────────
    if (interaction.isAutocomplete()) {
      const cmd = interaction.client.commands.get(interaction.commandName);
      if (await checkCommandAccess(interaction).catch(() => 'x')) return interaction.respond([]).catch(() => {});
      if (cmd?.autocomplete) await cmd.autocomplete(interaction).catch(console.error);
      return;
    }

    // ─── Select Menus ────────────────────────────────────────────────────────
    if (interaction.isStringSelectMenu()) {
      if (interaction.customId === 'config_menu') {
        const cmd = interaction.client.commands.get('config');
        if (cmd?.handleSelect) await cmd.handleSelect(interaction).catch(console.error);
        return;
      }
      if (interaction.customId === 'join_lang') {
        const cmd = interaction.client.commands.get('setup');
        if (cmd?.handleJoinLanguage) await cmd.handleJoinLanguage(interaction).catch(console.error);
        return;
      }
      if (interaction.customId === 'help_menu') {
        const cmd = interaction.client.commands.get('help');
        if (cmd?.handleSelect) await cmd.handleSelect(interaction).catch(console.error);
        return;
      }
      if (interaction.customId.startsWith('rr_')) {
        await handleRRInteraction(interaction);
        return;
      }
    }

    // ─── Buttons ─────────────────────────────────────────────────────────────
    if (interaction.isButton()) {
      if (interaction.customId.startsWith('rr_')) {
        await handleRRInteraction(interaction);
        return;
      }
      if (interaction.customId === 'verify_btn') {
        const cmd = interaction.client.commands.get('verification');
        if (cmd?.handleButton) await cmd.handleButton(interaction).catch(console.error);
        return;
      }
      if (interaction.customId === 'giveaway_enter') {
        const cmd = interaction.client.commands.get('giveaway');
        if (cmd?.handleButton) await cmd.handleButton(interaction).catch(console.error);
        return;
      }
      if (interaction.customId === 'ticket_open') {
        const cmd = interaction.client.commands.get('ticket');
        if (cmd?.handleButton) await cmd.handleButton(interaction).catch(console.error);
        return;
      }
      if (interaction.customId === 'ticket_close') {
        const cmd = interaction.client.commands.get('ticket');
        if (cmd?.handleCloseButton) await cmd.handleCloseButton(interaction).catch(console.error);
        return;
      }
    }
  },
};
