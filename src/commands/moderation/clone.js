// /clone channel | category | role — duplicate things on this server
import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { ok, err } from '../../utils/index.js';
import { hasPerm } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('clone')
    .setDescription('Duplicate a channel, a category or a role')
    .setDMPermission(false)
    .addSubcommand(s => s.setName('channel').setDescription('Duplicate a channel (same permissions & settings)')
      .addChannelOption(o => o.setName('channel').setDescription('Channel to duplicate').setRequired(true))
      .addStringOption(o => o.setName('name').setDescription('Name of the copy (default: same name)').setMaxLength(100)))
    .addSubcommand(s => s.setName('category').setDescription('Duplicate a category, with its channels')
      .addChannelOption(o => o.setName('category').setDescription('Category to duplicate').addChannelTypes(ChannelType.GuildCategory).setRequired(true))
      .addStringOption(o => o.setName('name').setDescription('Name of the copy').setMaxLength(100))
      .addBooleanOption(o => o.setName('with_channels').setDescription('Also duplicate the channels inside (default: yes)')))
    .addSubcommand(s => s.setName('role').setDescription('Duplicate a role (same permissions & look)')
      .addRoleOption(o => o.setName('role').setDescription('Role to duplicate').setRequired(true))
      .addStringOption(o => o.setName('name').setDescription('Name of the copy').setMaxLength(100))),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'role' && !await hasPerm(interaction, 'ManageRoles')) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    try {
      if (sub === 'channel') {
        const src = interaction.options.getChannel('channel');
        const copy = await src.clone({ name: interaction.options.getString('name') ?? undefined, reason: `[${interaction.user.tag}] /clone` });
        return interaction.editReply({ embeds: [ok(tr('Channel duplicated: {0}', `<#${copy.id}>`))] });
      }
      if (sub === 'category') {
        const src = interaction.options.getChannel('category');
        const withChannels = interaction.options.getBoolean('with_channels') ?? true;
        const copy = await src.clone({ name: interaction.options.getString('name') ?? undefined, reason: `[${interaction.user.tag}] /clone` });
        let n = 0;
        if (withChannels) {
          const kids = [...src.children.cache.values()].sort((a, b) => a.rawPosition - b.rawPosition);
          if (kids.length > 50) return interaction.editReply({ embeds: [err(tr('This category has too many channels to duplicate ({0}).', kids.length))] });
          for (const k of kids) { await k.clone({ parent: copy.id, reason: `[${interaction.user.tag}] /clone` }); n++; }
        }
        return interaction.editReply({ embeds: [ok(tr('Category duplicated: **{0}** ({1} channel(s)).', copy.name, n))] });
      }
      const src = interaction.options.getRole('role');
      if (src.managed || src.id === interaction.guild.id) return interaction.editReply({ embeds: [err(tr('This role cannot be given manually (managed or @everyone).'))] });
      const copy = await interaction.guild.roles.create({
        name: interaction.options.getString('name') ?? `${src.name} (copy)`.slice(0, 100),
        color: src.color, hoist: src.hoist, mentionable: src.mentionable, permissions: src.permissions,
        reason: `[${interaction.user.tag}] /clone`,
      });
      return interaction.editReply({ embeds: [ok(tr('Role duplicated: {0}', `<@&${copy.id}>`))] });
    } catch (e) {
      return interaction.editReply({ embeds: [err(tr('Discord refused: {0}', e.message))] });
    }
  },
};
