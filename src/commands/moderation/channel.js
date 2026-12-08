// /channel create | delete | rename | topic | nsfw | slowmode-free management helpers
import { SlashCommandBuilder, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { ok, err, warn } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder().setName('channel').setDescription('Create, rename or delete channels').setDMPermission(false)
    .addSubcommand(s => s.setName('create').setDescription('Create a channel')
      .addStringOption(o => o.setName('name').setDescription('Name').setRequired(true).setMaxLength(100))
      .addStringOption(o => o.setName('type').setDescription('Type (default: text)').addChoices({ name: 'Text', value: 'text' }, { name: 'Voice', value: 'voice' }, { name: 'Category', value: 'category' }))
      .addChannelOption(o => o.setName('category').setDescription('Parent category').addChannelTypes(ChannelType.GuildCategory)))
    .addSubcommand(s => s.setName('delete').setDescription('Delete a channel (with confirmation)').addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true)))
    .addSubcommand(s => s.setName('rename').setDescription('Rename a channel')
      .addChannelOption(o => o.setName('channel').setDescription('Channel').setRequired(true)).addStringOption(o => o.setName('name').setDescription('New name').setRequired(true).setMaxLength(100)))
    .addSubcommand(s => s.setName('topic').setDescription('Change a text channel topic')
      .addChannelOption(o => o.setName('channel').setDescription('Channel').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
      .addStringOption(o => o.setName('topic').setDescription('New topic (empty = clear)').setMaxLength(1024)))
    .addSubcommand(s => s.setName('nsfw').setDescription('Turn the NSFW flag on/off')
      .addChannelOption(o => o.setName('channel').setDescription('Channel').addChannelTypes(ChannelType.GuildText).setRequired(true))
      .addBooleanOption(o => o.setName('enabled').setDescription('NSFW?').setRequired(true))),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), by = `[${interaction.user.tag}] /channel`;
    try {
      if (sub === 'create') {
        const t = interaction.options.getString('type') ?? 'text';
        const c = await interaction.guild.channels.create({ name: interaction.options.getString('name'), type: { text: ChannelType.GuildText, voice: ChannelType.GuildVoice, category: ChannelType.GuildCategory }[t],
          parent: t === 'category' ? undefined : (interaction.options.getChannel('category')?.id ?? undefined), reason: by });
        return interaction.reply({ embeds: [ok(tr('Channel created: {0}', `<#${c.id}>`))], ephemeral: true });
      }
      const c = interaction.options.getChannel('channel');
      if (sub === 'rename') { await c.setName(interaction.options.getString('name'), by); return interaction.reply({ embeds: [ok(tr('Channel renamed to **{0}**.', interaction.options.getString('name')))], ephemeral: true }); }
      if (sub === 'topic') { await c.setTopic(interaction.options.getString('topic') ?? '', by); return interaction.reply({ embeds: [ok(tr('Topic updated.'))], ephemeral: true }); }
      if (sub === 'nsfw') { await c.setNSFW(interaction.options.getBoolean('enabled'), by); return interaction.reply({ embeds: [ok(tr('NSFW flag updated.'))], ephemeral: true }); }
      // delete (confirmation)
      const msg = await interaction.reply({ ephemeral: true, fetchReply: true, embeds: [warn(tr('Delete **{0}**? This cannot be undone.', c.name))],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('cd:yes').setLabel(tr('Yes, delete')).setStyle(ButtonStyle.Danger), new ButtonBuilder().setCustomId('cd:no').setLabel(tr('Cancel')).setStyle(ButtonStyle.Secondary))] });
      let p; try { p = await msg.awaitMessageComponent({ filter: i => i.user.id === interaction.user.id, time: 30_000 }); } catch { return interaction.editReply({ embeds: [warn(tr('Timed out: nothing was changed.'))], components: [] }).catch(() => {}); }
      if (p.customId === 'cd:no') return p.update({ embeds: [warn(tr('Cancelled.'))], components: [] });
      await c.delete(by);
      return p.update({ embeds: [ok(tr('Channel **{0}** deleted.', c.name))], components: [] }).catch(() => {});
    } catch (e) { return (interaction.replied || interaction.deferred ? interaction.editReply : interaction.reply).call(interaction, { embeds: [err(tr('Discord refused: {0}', e.message))], ephemeral: true }); }
  },
};
