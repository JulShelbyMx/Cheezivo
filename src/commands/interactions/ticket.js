// src/commands/interactions/ticket.js
import { localizeDefault } from '../../utils/defaults.js';
import { currentLang } from '../../utils/lang.js';
import {
  SlashCommandBuilder, PermissionFlagsBits, ChannelType,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
  PermissionsBitField, EmbedBuilder,
} from 'discord.js';
import { ok, err, makeEmbed, Colors } from '../../utils/index.js';
import { getGuild, getTicketConfig, Ticket, TicketConfig } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageGuild')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

async function isSupportOrAdmin(interaction, tcfg) {
  if (interaction.memberPermissions.has('ManageChannels')) return true;
  const cfg = await getGuild(interaction.guild.id);
  if ((cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r))) return true;
  return (tcfg.supportRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Ticket system')
    .addSubcommand(s => s
      .setName('setup')
      .setDescription('Configure the ticket system')
      .addChannelOption(o => o.setName('category').setDescription('Category where ticket channels will be created').setRequired(true).addChannelTypes(ChannelType.GuildCategory))
      .addChannelOption(o => o.setName('log_channel').setDescription('Channel where closed tickets are logged'))
      .addStringOption(o => o.setName('welcome_message').setDescription('Message sent when a ticket is opened — use {user}')))
    .addSubcommand(s => s
      .setName('panel')
      .setDescription('Send a panel with an Open Ticket button')
      .addStringOption(o => o.setName('title').setDescription('Panel title').setRequired(true))
      .addStringOption(o => o.setName('description').setDescription('Panel description').setRequired(true))
      .addChannelOption(o => o.setName('channel').setDescription('Where to send the panel').addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(s => s
      .setName('open')
      .setDescription('Open a ticket')
      .addStringOption(o => o.setName('subject').setDescription('Subject / reason')))
    .addSubcommand(s => s
      .setName('close')
      .setDescription('Close the current ticket'))
    .addSubcommand(s => s
      .setName('add')
      .setDescription('Add a user to the current ticket')
      .addUserOption(o => o.setName('user').setDescription('User to add').setRequired(true)))
    .addSubcommand(s => s
      .setName('remove')
      .setDescription('Remove a user from the current ticket')
      .addUserOption(o => o.setName('user').setDescription('User to remove').setRequired(true)))
    .addSubcommand(s => s
      .setName('mod')
      .setDescription('Add or remove a support role')
      .addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true)
        .addChoices({ name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }))
      .addRoleOption(o => o.setName('role').setDescription('Support role').setRequired(true))),

  async execute(interaction) {
    const tcfg = await getTicketConfig(interaction.guild.id);
    const sub  = interaction.options.getSubcommand();

    // ── SETUP ─────────────────────────────────────────────────────────────────
    if (sub === 'setup') {
      if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      const category = interaction.options.getChannel('category');
      const logCh    = interaction.options.getChannel('log_channel');
      const welcome  = interaction.options.getString('welcome_message');
      tcfg.enabled    = true;
      tcfg.categoryId = category.id;
      if (logCh)   tcfg.logChannelId  = logCh.id;
      if (welcome) tcfg.welcomeMessage = welcome;
      await tcfg.save();
      return interaction.editReply({ embeds: [ok(tr('Ticket system configured!\nCategory: **{0}**\nUse `/ticket panel` to send an opening panel.', category.name))] });
    }

    // ── PANEL ─────────────────────────────────────────────────────────────────
    if (sub === 'panel') {
      if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
      if (!tcfg.enabled) return interaction.reply({ embeds: [err(tr('Ticket system not configured. Use `/ticket setup` first.'))], ephemeral: true });
      const title   = interaction.options.getString('title');
      const desc    = interaction.options.getString('description');
      const channel = interaction.options.getChannel('channel') ?? interaction.channel;

      const embed = new EmbedBuilder()
        .setColor(Colors.brand).setTitle(`🎫 ${title}`).setDescription(desc).setTimestamp();
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket_open').setLabel(tr('📩 Open a ticket')).setStyle(ButtonStyle.Primary)
      );
      await channel.send({ embeds: [embed], components: [row] });
      return interaction.reply({ embeds: [ok(tr('Panel sent to <#{0}>!', channel.id))], ephemeral: true });
    }

    // ── OPEN ──────────────────────────────────────────────────────────────────
    if (sub === 'open') {
      await openTicket(interaction, tcfg, interaction.options.getString('subject'));
      return;
    }

    // ── CLOSE ─────────────────────────────────────────────────────────────────
    if (sub === 'close') {
      await closeTicket(interaction, tcfg);
      return;
    }

    // ── ADD ───────────────────────────────────────────────────────────────────
    if (sub === 'add') {
      if (!await isSupportOrAdmin(interaction, tcfg)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
      const user = interaction.options.getUser('user');
      await interaction.channel.permissionOverwrites.edit(user.id, { ViewChannel: true, SendMessages: true });
      return interaction.reply({ embeds: [ok(tr('<@{0}> added to this ticket.', user.id))] });
    }

    // ── REMOVE ────────────────────────────────────────────────────────────────
    if (sub === 'remove') {
      if (!await isSupportOrAdmin(interaction, tcfg)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
      const user = interaction.options.getUser('user');
      await interaction.channel.permissionOverwrites.edit(user.id, { ViewChannel: false });
      return interaction.reply({ embeds: [ok(tr('<@{0}> removed from this ticket.', user.id))] });
    }

    // ── MOD ───────────────────────────────────────────────────────────────────
    if (sub === 'mod') {
      if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
      await interaction.deferReply({ ephemeral: true });
      const action = interaction.options.getString('action');
      const role   = interaction.options.getRole('role');
      if (!tcfg.supportRoles) tcfg.supportRoles = [];
      if (action === 'add') { if (!tcfg.supportRoles.includes(role.id)) tcfg.supportRoles.push(role.id); }
      else { tcfg.supportRoles = tcfg.supportRoles.filter(r => r !== role.id); }
      await tcfg.save();
      return interaction.editReply({ embeds: [ok(tr('<@&{0}> {1} support role.', role.id, tr(action === 'add' ? 'added as' : 'removed from')))] });
    }
  },

  // Handle button "Open a ticket"
  async handleButton(interaction) {
    const tcfg = await getTicketConfig(interaction.guild.id);
    await openTicket(interaction, tcfg, null);
  },

  // Handle "Close ticket" button
  async handleCloseButton(interaction) {
    const tcfg = await getTicketConfig(interaction.guild.id);
    await closeTicket(interaction, tcfg);
  },
};

// ── Helpers ───────────────────────────────────────────────────────────────────
async function openTicket(interaction, tcfg, subject) {
  if (!tcfg.enabled || !tcfg.categoryId) {
    return interaction.reply({ embeds: [err(tr('Ticket system is not configured.'))], ephemeral: true });
  }

  // Check if user already has an open ticket
  const existing = await Ticket.findOne({ guildId: interaction.guild.id, userId: interaction.user.id, status: 'open' });
  if (existing) {
    return interaction.reply({ embeds: [err(tr('You already have an open ticket: <#{0}>.', existing.channelId))], ephemeral: true });
  }

  await interaction.deferReply({ ephemeral: true });

  tcfg.counter = (tcfg.counter ?? 0) + 1;
  await tcfg.save();

  const channelName = `ticket-${String(tcfg.counter).padStart(4, '0')}`;
  const category = interaction.guild.channels.cache.get(tcfg.categoryId);

  // Build permission overwrites
  const overwrites = [
    { id: interaction.guild.roles.everyone, deny: [PermissionsBitField.Flags.ViewChannel] },
    { id: interaction.user.id, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory] },
  ];
  for (const roleId of (tcfg.supportRoles ?? [])) {
    overwrites.push({ id: roleId, allow: [PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages, PermissionsBitField.Flags.ReadMessageHistory, PermissionsBitField.Flags.ManageMessages] });
  }

  const channel = await interaction.guild.channels.create({
    name: channelName,
    type: ChannelType.GuildText,
    parent: category?.id,
    permissionOverwrites: overwrites,
    topic: tr('Ticket #{0} — {1}{2}', tcfg.counter, interaction.user.tag, subject ? ` — ${subject}` : ''),
  });

  const ticket = await Ticket.create({
    guildId: interaction.guild.id,
    channelId: channel.id,
    userId: interaction.user.id,
    number: tcfg.counter,
    subject: subject ?? tr('No subject'),
    status: 'open',
  });

  const welcomeText = localizeDefault(tcfg.welcomeMessage, 'ticketWelcome', currentLang()).replace('{user}', interaction.user.toString());
  const supportMentions = (tcfg.supportRoles ?? []).map(r => `<@&${r}>`).join(' ');

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket_close').setLabel(tr('🔒 Close ticket')).setStyle(ButtonStyle.Danger)
  );

  await channel.send({
    content: `${interaction.user.toString()}${supportMentions ? ` ${supportMentions}` : ''}`,
    embeds: [makeEmbed({
      color: Colors.brand,
      title: tr('🎫 Ticket #{0}', String(tcfg.counter).padStart(4, '0')),
      description: welcomeText,
      fields: subject ? [{ name: tr('Subject'), value: subject }] : [],
      footer: { text: tr('Use the button below to close this ticket') },
    })],
    components: [row],
  });

  return interaction.editReply({ embeds: [ok(tr('Your ticket has been created: {0}', channel.toString()))] });
}

async function closeTicket(interaction, tcfg) {
  const ticket = await Ticket.findOne({ guildId: interaction.guild.id, channelId: interaction.channel.id, status: 'open' });
  if (!ticket) return interaction.reply({ embeds: [err(tr('This is not an open ticket channel.'))], ephemeral: true });

  const isSup = await isSupportOrAdmin(interaction, tcfg);
  const isOwner = ticket.userId === interaction.user.id;
  if (!isSup && !isOwner) return interaction.reply({ embeds: [err(tr('You don\'t have permission to close this ticket.'))], ephemeral: true });

  await interaction.deferReply();

  ticket.status   = 'closed';
  ticket.closedAt = new Date();
  ticket.closedBy = interaction.user.id;
  await ticket.save();

  // Log if configured
  if (tcfg.logChannelId) {
    const logCh = interaction.guild.channels.cache.get(tcfg.logChannelId);
    if (logCh) {
      const opener = await interaction.client.users.fetch(ticket.userId).catch(() => null);
      await logCh.send({ embeds: [makeEmbed({
        color: Colors.error,
        title: tr('🎫 Ticket #{0} closed', String(ticket.number).padStart(4, '0')),
        fields: [
          { name: tr('Opened by'),  value: opener ? opener.tag : ticket.userId, inline: true },
          { name: tr('Closed by'),  value: interaction.user.tag, inline: true },
          { name: tr('Subject'),    value: ticket.subject ?? tr('None'), inline: false },
          { name: tr('Opened at'),  value: `<t:${Math.floor(ticket.createdAt.getTime() / 1000)}:R>`, inline: true },
        ],
      })] }).catch(() => {});
    }
  }

  await interaction.editReply({ embeds: [makeEmbed({ color: Colors.error, description: tr('🔒 Ticket closed. Deleting in 5 seconds...') })] });
  setTimeout(() => interaction.channel.delete().catch(() => {}), 5000);
}
