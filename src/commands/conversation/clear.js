// src/commands/conversation/clear.js
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageMessages')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

const CUTOFF_14D = 14 * 24 * 60 * 60 * 1000;

// Delete messages one by one — works regardless of author, role hierarchy or bot
// Uses bulkDelete only for recent messages (faster), falls back to individual delete
async function deleteMessages(channel, messages) {
  const cutoff  = Date.now() - CUTOFF_14D;
  const msgArr  = [...messages.values()];
  const recent  = msgArr.filter(m => m.createdTimestamp > cutoff);
  const old     = msgArr.filter(m => m.createdTimestamp <= cutoff);
  let deleted   = 0;

  // BulkDelete recent messages in batches of 100
  for (let i = 0; i < recent.length; i += 100) {
    const batch = recent.slice(i, i + 100);
    try {
      const result = await channel.bulkDelete(batch, true);
      deleted += result.size;
    } catch {
      // bulkDelete failed (e.g. single message) — delete individually
      for (const msg of batch) {
        await msg.delete().catch(() => {});
        deleted++;
        await new Promise(r => setTimeout(r, 300));
      }
    }
  }

  // Old messages (>14 days) must be deleted individually
  for (const msg of old) {
    await msg.delete().catch(() => {});
    deleted++;
    await new Promise(r => setTimeout(r, 300));
  }

  return deleted;
}

export default {
  data: new SlashCommandBuilder()
    .setName('clear')
    .setDescription('Delete messages in bulk')

    // ── Subcommand: amount ────────────────────────────────────────────────────
    .addSubcommand(s => s
      .setName('amount')
      .setDescription('Delete the last X messages')
      .addIntegerOption(o => o.setName('count').setDescription('Number of messages (1-1000)').setRequired(true).setMinValue(1).setMaxValue(1000))
      .addUserOption(o => o.setName('user').setDescription('Only messages from this user'))
      .addStringOption(o => o.setName('filter').setDescription('Filter type').addChoices(
        { name: 'All messages', value: 'all'   },
        { name: 'Bots only',    value: 'bots'  },
        { name: 'Links only',   value: 'links' },
      )))

    // ── Subcommand: range ─────────────────────────────────────────────────────
    .addSubcommand(s => s
      .setName('range')
      .setDescription('Delete all messages between two message IDs (inclusive)')
      .addStringOption(o => o.setName('first').setDescription('ID of the FIRST (oldest) message').setRequired(true))
      .addStringOption(o => o.setName('last').setDescription('ID of the LAST (newest) message').setRequired(true))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });

    const sub     = interaction.options.getSubcommand();
    const channel = interaction.channel;

    // ── AMOUNT ────────────────────────────────────────────────────────────────
    if (sub === 'amount') {
      const count   = interaction.options.getInteger('count');
      const user    = interaction.options.getUser('user');
      const filter  = interaction.options.getString('filter') ?? 'all';
      let deleted   = 0;
      let toDelete  = count;

      while (toDelete > 0) {
        const fetched = await channel.messages.fetch({ limit: Math.min(toDelete, 100) });
        if (fetched.size === 0) break;

        let filtered = fetched;
        if (user)               filtered = filtered.filter(m => m.author.id === user.id);
        if (filter === 'bots')  filtered = filtered.filter(m => m.author.bot);
        if (filter === 'links') filtered = filtered.filter(m => /https?:\/\//.test(m.content));

        deleted  += await deleteMessages(channel, filtered);
        toDelete -= fetched.size;
        if (fetched.size < 100) break;
      }

      return interaction.editReply({ embeds: [ok(tr('Deleted **{0}** message(s).', deleted))] });
    }

    // ── RANGE ─────────────────────────────────────────────────────────────────
    if (sub === 'range') {
      const firstId = interaction.options.getString('first');
      const lastId  = interaction.options.getString('last');

      // Validate both messages exist in this channel
      const firstMsg = await channel.messages.fetch(firstId).catch(() => null);
      const lastMsg  = await channel.messages.fetch(lastId).catch(() => null);

      if (!firstMsg) return interaction.editReply({ embeds: [err(tr('First message `{0}` not found in this channel.', firstId))] });
      if (!lastMsg)  return interaction.editReply({ embeds: [err(tr('Last message `{0}` not found in this channel.', lastId))] });

      // Always work oldest → newest regardless of input order
      const olderTs = Math.min(firstMsg.createdTimestamp, lastMsg.createdTimestamp);
      const newerTs = Math.max(firstMsg.createdTimestamp, lastMsg.createdTimestamp);
      const olderId = firstMsg.createdTimestamp <= lastMsg.createdTimestamp ? firstMsg.id : lastMsg.id;
      const newerId = firstMsg.createdTimestamp <= lastMsg.createdTimestamp ? lastMsg.id : firstMsg.id;

      // Collect all messages in range using "before" cursor starting from just after newest
      const toDelete = new Map();
      toDelete.set(firstMsg.id, firstMsg);
      toDelete.set(lastMsg.id,  lastMsg);

      let cursor = newerId;
      while (true) {
        const batch = await channel.messages.fetch({ limit: 100, before: cursor }).catch(() => null);
        if (!batch || batch.size === 0) break;

        let reachedEnd = false;
        for (const [id, msg] of batch) {
          if (msg.createdTimestamp < olderTs) { reachedEnd = true; break; }
          toDelete.set(id, msg);
        }

        if (reachedEnd || batch.size < 100) break;
        cursor = batch.last().id;
      }

      if (toDelete.size === 0) return interaction.editReply({ embeds: [err(tr('No messages found in this range.'))] });

      await interaction.editReply({ embeds: [makeEmbed({ color: Colors.warn, description: tr('⏳ Deleting **{0}** messages... This may take a moment.', toDelete.size) })] });

      const deleted = await deleteMessages(channel, toDelete);

      return interaction.editReply({ embeds: [ok(tr('Deleted **{0}** message(s) in the selected range.', deleted))] });
    }
  },

  // Prefix command support: !clear 50
  prefixExecute: async function(message, args) {
    const amount = parseInt(args[0]);
    if (isNaN(amount) || amount < 1 || amount > 1000) return message.reply(tr('Usage: `!clear <1-1000>`'));
    const fetched = await message.channel.messages.fetch({ limit: Math.min(amount, 100) });
    await message.channel.bulkDelete(fetched, true).catch(() => {});
    const reply = await message.channel.send(tr('✅ Done.'));
    setTimeout(() => reply.delete().catch(() => {}), 3000);
  },
};
