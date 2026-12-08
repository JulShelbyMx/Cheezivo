// src/commands/bot/levels.js — configure the XP system
import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { ok, err } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ManageGuild')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('levels')
    .setDescription('Configure the XP & levels system')
    .addSubcommand(s => s
      .setName('setup')
      .setDescription('Enable the levels system')
      .addChannelOption(o => o.setName('channel').setDescription('Channel for level-up announcements (leave empty = same channel as message)').addChannelTypes(ChannelType.GuildText))
      .addNumberOption(o => o.setName('multiplier').setDescription('XP multiplier (default 1.0 = normal)').setMinValue(0.1).setMaxValue(10)))
    .addSubcommand(s => s
      .setName('disable')
      .setDescription('Disable the levels system'))
    .addSubcommand(s => s
      .setName('ignore')
      .setDescription('Ignore a channel or role from earning XP')
      .addStringOption(o => o.setName('action').setDescription('Add or remove').setRequired(true).addChoices(
        { name: 'Add',    value: 'add'    },
        { name: 'Remove', value: 'remove' },
      ))
      .addChannelOption(o => o.setName('channel').setDescription('Channel to ignore'))
      .addRoleOption(o => o.setName('role').setDescription('Role to ignore'))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });

    const sub = interaction.options.getSubcommand();
    const cfg = await getGuild(interaction.guild.id);
    if (!cfg.levels) cfg.levels = {};

    if (sub === 'setup') {
      const channel    = interaction.options.getChannel('channel');
      const multiplier = interaction.options.getNumber('multiplier');
      cfg.levels.enabled    = true;
      if (channel)    cfg.levels.channelId   = channel.id;
      if (multiplier) cfg.levels.multiplier  = multiplier;
      cfg.markModified('levels');
      await cfg.save();
      return interaction.editReply({ embeds: [ok(
        tr('✅ Levels system enabled!\n') +
        tr('📣 Announcements: {0}\n', channel ? `<#${channel.id}>` : tr('Same channel as message')) +
        tr('⚡ Multiplier: {0}x', multiplier ?? cfg.levels.multiplier ?? 1)
      )] });
    }

    if (sub === 'disable') {
      cfg.levels.enabled = false;
      cfg.markModified('levels');
      await cfg.save();
      return interaction.editReply({ embeds: [ok(tr('Levels system disabled.'))] });
    }

    if (sub === 'ignore') {
      const action  = interaction.options.getString('action');
      const channel = interaction.options.getChannel('channel');
      const role    = interaction.options.getRole('role');
      if (!channel && !role) return interaction.editReply({ embeds: [err(tr('Provide a channel or a role.'))] });

      if (!cfg.levels.ignoredChannels) cfg.levels.ignoredChannels = [];
      if (!cfg.levels.ignoredRoles)    cfg.levels.ignoredRoles    = [];

      if (channel) {
        if (action === 'add' && !cfg.levels.ignoredChannels.includes(channel.id)) cfg.levels.ignoredChannels.push(channel.id);
        if (action === 'remove') cfg.levels.ignoredChannels = cfg.levels.ignoredChannels.filter(c => c !== channel.id);
      }
      if (role) {
        if (action === 'add' && !cfg.levels.ignoredRoles.includes(role.id)) cfg.levels.ignoredRoles.push(role.id);
        if (action === 'remove') cfg.levels.ignoredRoles = cfg.levels.ignoredRoles.filter(r => r !== role.id);
      }

      cfg.markModified('levels');
      await cfg.save();
      const target = channel ? `<#${channel.id}>` : `<@&${role.id}>`;
      return interaction.editReply({ embeds: [ok(tr('{0} {1} earn XP.', target, tr(action === 'add' ? 'will no longer' : 'will now')))] });
    }
  },
};
