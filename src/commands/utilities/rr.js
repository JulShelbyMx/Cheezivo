// src/commands/utilities/rr.js
import {
  SlashCommandBuilder, PermissionFlagsBits,
  ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
} from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { ReactionRole, getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageRoles')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

const INTERFACE_LABELS = {
  get buttons()   { return tr('🔘 Buttons'); },
  get dropdown()  { return tr('📋 Dropdown menu'); },
  get reactions() { return tr('💬 Reactions'); },
};

export default {
  data: new SlashCommandBuilder()
    .setName('rr')
    .setDescription('Reaction roles — attach to any message')

    .addSubcommand(s => s
      .setName('attach')
      .setDescription('Attach reaction roles to an existing message')
      .addStringOption(o => o.setName('message_id').setDescription('ID of the message to attach RR to').setRequired(true))
      .addStringOption(o => o.setName('interface').setDescription('How users interact with the RR').setRequired(true).addChoices(
        { name: '🔘 Buttons — clickable buttons under the message', value: 'buttons'   },
        { name: '📋 Dropdown — select menu with all roles',         value: 'dropdown'  },
        { name: '💬 Reactions — classic emoji reactions',           value: 'reactions' },
      ))
      .addStringOption(o => o.setName('mode').setDescription('Role assignment mode').addChoices(
        { name: '🔵 Multiple — pick as many as you want (default)', value: 'multiple' },
        { name: '🟡 Unique — only one role at a time',               value: 'unique'   },
        { name: '🟢 Toggle — click again to remove',                  value: 'toggle'   },
        { name: '⏳ Temporary — role expires after a set time',        value: 'temp'     },
      ))
      .addIntegerOption(o => o.setName('temp_minutes').setDescription('For temp mode: minutes the role lasts').setMinValue(1)))

    .addSubcommand(s => s
      .setName('addoption')
      .setDescription('Add a role option to an RR message')
      .addStringOption(o => o.setName('message_id').setDescription('RR message ID').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role to assign').setRequired(true))
      .addStringOption(o => o.setName('label').setDescription('Button/dropdown label (not needed for reactions)').setRequired(false))
      .addStringOption(o => o.setName('emoji').setDescription('Emoji (required for reactions, optional for buttons/dropdown)'))
      .addStringOption(o => o.setName('description').setDescription('Short description (dropdown only)')))

    .addSubcommand(s => s
      .setName('removeoption')
      .setDescription('Remove a role option')
      .addStringOption(o => o.setName('message_id').setDescription('RR message ID').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role to remove').setRequired(true)))

    .addSubcommand(s => s
      .setName('restrict')
      .setDescription('Restrict RR access by role')
      .addStringOption(o => o.setName('message_id').setDescription('RR message ID').setRequired(true))
      .addStringOption(o => o.setName('type').setDescription('Type').setRequired(true).addChoices(
        { name: 'Required (must have to use)', value: 'required' },
        { name: 'Blacklist (blocked from using)', value: 'blacklist' },
      ))
      .addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true).addChoices(
        { name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' },
      ))
      .addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)))

    .addSubcommand(s => s
      .setName('delete')
      .setDescription('Remove RR from a message')
      .addStringOption(o => o.setName('message_id').setDescription('RR message ID').setRequired(true)))

    .addSubcommand(s => s
      .setName('list')
      .setDescription('List all reaction role messages')),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();

    // ── ATTACH ────────────────────────────────────────────────────────────────
    if (sub === 'attach') {
      const messageId  = interaction.options.getString('message_id');
      const iface      = interaction.options.getString('interface'); // buttons | dropdown | reactions
      const mode       = interaction.options.getString('mode') ?? 'multiple';
      const tempMin    = interaction.options.getInteger('temp_minutes');

      const msg = await interaction.channel.messages.fetch(messageId).catch(() => null);
      if (!msg) return interaction.editReply({ embeds: [err(tr('Message not found in this channel.'))] });

      const existing = await ReactionRole.findOne({ guildId: interaction.guild.id, messageId });
      if (existing) return interaction.editReply({ embeds: [err(tr('This message already has RR attached. Use `/rr delete` first.'))] });

      await ReactionRole.create({
        guildId: interaction.guild.id,
        channelId: interaction.channel.id,
        messageId, mode,
        interface: iface,
        // keep useSelect for backwards compat
        useSelect: iface === 'dropdown',
        tempDuration: tempMin,
        options: [],
      });

      const hint = iface === 'reactions'
        ? tr('⚠️ For reactions, make sure to provide an **emoji** in `/rr addoption`.')
        : tr('Use `/rr addoption message_id:{0}` to add roles.', messageId);

      return interaction.editReply({ embeds: [makeEmbed({
        color: Colors.success,
        title: tr('✅ Reaction roles attached!'),
        fields: [
          { name: tr('Message'),   value: `[Jump](https://discord.com/channels/${interaction.guild.id}/${interaction.channel.id}/${messageId})`, inline: true },
          { name: tr('Mode'),      value: mode, inline: true },
          { name: tr('Interface'), value: INTERFACE_LABELS[iface] ?? iface, inline: true },
          { name: tr('Next step'), value: hint },
        ],
      })] });
    }

    // ── ADD OPTION ────────────────────────────────────────────────────────────
    if (sub === 'addoption') {
      const messageId = interaction.options.getString('message_id');
      const role      = interaction.options.getRole('role');
      const label     = interaction.options.getString('label') ?? role.name;
      const emoji     = interaction.options.getString('emoji');
      const desc      = interaction.options.getString('description');

      const cfg = await ReactionRole.findOne({ guildId: interaction.guild.id, messageId });
      if (!cfg) return interaction.editReply({ embeds: [err(tr('No RR found for this message. Use `/rr attach` first.'))] });

      const iface = cfg.interface ?? (cfg.useSelect ? 'dropdown' : 'buttons');

      // Reactions require an emoji
      if (iface === 'reactions' && !emoji) {
        return interaction.editReply({ embeds: [err(tr('Reaction mode requires an **emoji**. Provide one with the `emoji` option.'))] });
      }

      if (cfg.options.length >= (iface === 'reactions' ? 20 : 25)) {
        return interaction.editReply({ embeds: [err(tr('Maximum options reached for this interface.'))] });
      }
      if (cfg.options.some(o => o.roleId === role.id)) {
        return interaction.editReply({ embeds: [err(tr('**{0}** is already in this RR.', role.name))] });
      }

      cfg.options.push({ emoji, label, description: desc, roleId: role.id });
      await cfg.save();
      await updateRRMessage(interaction.guild, cfg, interaction.client);

      return interaction.editReply({ embeds: [ok(tr('**{0}**{1} → <@&{2}> added! ({3} total)', label, emoji ? ` ${emoji}` : '', role.id, cfg.options.length))] });
    }

    // ── REMOVE OPTION ─────────────────────────────────────────────────────────
    if (sub === 'removeoption') {
      const messageId = interaction.options.getString('message_id');
      const role      = interaction.options.getRole('role');
      const cfg = await ReactionRole.findOne({ guildId: interaction.guild.id, messageId });
      if (!cfg) return interaction.editReply({ embeds: [err(tr('RR not found.'))] });

      // Remove reaction if reaction mode
      const iface = cfg.interface ?? (cfg.useSelect ? 'dropdown' : 'buttons');
      if (iface === 'reactions') {
        const opt = cfg.options.find(o => o.roleId === role.id);
        if (opt?.emoji) {
          const ch = interaction.guild.channels.cache.get(cfg.channelId);
          const msg = await ch?.messages.fetch(messageId).catch(() => null);
          if (msg) await msg.reactions.cache.get(opt.emoji)?.remove().catch(() => {});
        }
      }

      const before = cfg.options.length;
      cfg.options = cfg.options.filter(o => o.roleId !== role.id);
      if (cfg.options.length === before) return interaction.editReply({ embeds: [err(tr('**{0}** not found in this RR.', role.name))] });
      await cfg.save();
      if (iface !== 'reactions') await updateRRMessage(interaction.guild, cfg, interaction.client);
      return interaction.editReply({ embeds: [ok(tr('**{0}** removed. ({1} left)', role.name, cfg.options.length))] });
    }

    // ── RESTRICT ──────────────────────────────────────────────────────────────
    if (sub === 'restrict') {
      const messageId = interaction.options.getString('message_id');
      const type      = interaction.options.getString('type');
      const action    = interaction.options.getString('action');
      const role      = interaction.options.getRole('role');
      const cfg = await ReactionRole.findOne({ guildId: interaction.guild.id, messageId });
      if (!cfg) return interaction.editReply({ embeds: [err(tr('RR not found.'))] });
      const field = type === 'required' ? 'requiredRoles' : 'blacklistRoles';
      if (!cfg[field]) cfg[field] = [];
      if (action === 'add') { if (!cfg[field].includes(role.id)) cfg[field].push(role.id); }
      else { cfg[field] = cfg[field].filter(r => r !== role.id); }
      await cfg.save();
      return interaction.editReply({ embeds: [ok(action === 'add' ? tr('**{0}** added to **{1}** list.', role.name, type) : tr('**{0}** removed from **{1}** list.', role.name, type))] });
    }

    // ── DELETE ────────────────────────────────────────────────────────────────
    if (sub === 'delete') {
      const messageId = interaction.options.getString('message_id');
      const cfg = await ReactionRole.findOneAndDelete({ guildId: interaction.guild.id, messageId });
      if (!cfg) return interaction.editReply({ embeds: [err(tr('RR not found.'))] });

      const ch = interaction.guild.channels.cache.get(cfg.channelId);
      const msg = await ch?.messages.fetch(messageId).catch(() => null);
      if (msg) {
        const iface = cfg.interface ?? (cfg.useSelect ? 'dropdown' : 'buttons');
        if (iface === 'reactions') {
          await msg.reactions.removeAll().catch(() => {});
        } else if (msg.author.id === interaction.client.user.id) {
          await msg.edit({ components: [] }).catch(() => {});
        }
      }
      return interaction.editReply({ embeds: [ok(tr('Reaction roles removed from the message.'))] });
    }

    // ── LIST ──────────────────────────────────────────────────────────────────
    if (sub === 'list') {
      const all = await ReactionRole.find({ guildId: interaction.guild.id });
      if (!all.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('No reaction roles yet. Use `/rr attach` to get started.') })] });
      const fields = all.slice(0, 10).map(r => ({
        name: `\`${r.messageId}\``,
        value: tr('<#{0}> | Mode: **{1}** | Interface: **{2}** | Options: {3}', r.channelId, r.mode, INTERFACE_LABELS[r.interface] ?? r.interface ?? 'buttons', r.options.length),
      }));
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🎭 Reaction Roles ({0})', all.length), fields })] });
    }
  },
};

// ── Update message components (buttons/dropdown) ──────────────────────────────
export async function updateRRMessage(guild, cfg, client) {
  try {
    const iface = cfg.interface ?? (cfg.useSelect ? 'dropdown' : 'buttons');
    const ch = guild.channels.cache.get(cfg.channelId);
    if (!ch) return;
    const msg = await ch.messages.fetch(cfg.messageId).catch(() => null);
    if (!msg) return;

    if (iface === 'reactions') {
      // Add the new emoji reaction to the message
      const lastOption = cfg.options[cfg.options.length - 1];
      if (lastOption?.emoji) await msg.react(lastOption.emoji).catch(() => {});
    } else {
      await msg.edit({ components: buildComponents(cfg) });
    }
  } catch (e) {
    console.error('[RR] updateRRMessage error:', e.message);
  }
}

// ── Build buttons or dropdown ─────────────────────────────────────────────────
function buildComponents(cfg) {
  if (cfg.options.length === 0) return [];
  const iface = cfg.interface ?? (cfg.useSelect ? 'dropdown' : 'buttons');

  if (iface === 'dropdown') {
    const select = new StringSelectMenuBuilder()
      .setCustomId(`rr_sel_${cfg.messageId}`)
      .setPlaceholder(tr('Select a role...'))
      .setMinValues(1)
      .setMaxValues(cfg.mode === 'unique' ? 1 : Math.min(cfg.options.length, 25))
      .addOptions(cfg.options.slice(0, 25).map(opt => {
        const o = { label: opt.label ?? tr('Role'), value: opt.roleId };
        if (opt.emoji) o.emoji = opt.emoji;
        if (opt.description) o.description = opt.description.slice(0, 100);
        return o;
      }));
    return [new ActionRowBuilder().addComponents(select)];
  }

  // Buttons (default)
  const rows = [];
  for (let i = 0; i < Math.min(cfg.options.length, 25); i += 5) {
    const row = new ActionRowBuilder();
    for (const opt of cfg.options.slice(i, i + 5)) {
      const btn = new ButtonBuilder()
        .setCustomId(`rr_btn_${cfg.messageId}_${opt.roleId}`)
        .setLabel(opt.label ?? tr('Role'))
        .setStyle(ButtonStyle.Secondary);
      if (opt.emoji) { try { btn.setEmoji(opt.emoji); } catch {} }
      row.addComponents(btn);
    }
    rows.push(row);
  }
  return rows;
}
