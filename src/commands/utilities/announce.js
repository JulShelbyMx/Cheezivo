// /announce — post a nice announcement embed (with an optional ping) in a channel
import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder().setName('announce').setDescription('Post an announcement embed').setDMPermission(false)
    .addStringOption(o => o.setName('title').setDescription('Title').setRequired(true).setMaxLength(200))
    .addStringOption(o => o.setName('message').setDescription('Text (use \\n for a new line)').setRequired(true).setMaxLength(3500))
    .addChannelOption(o => o.setName('channel').setDescription('Where to post (default: here)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement))
    .addStringOption(o => o.setName('ping').setDescription('Ping').addChoices({ name: '@everyone', value: 'everyone' }, { name: '@here', value: 'here' }))
    .addRoleOption(o => o.setName('role').setDescription('Role to ping'))
    .addStringOption(o => o.setName('color').setDescription('Hex color, e.g. #F5C542')),
  async execute(interaction) {
    const channel = interaction.options.getChannel('channel') ?? interaction.channel;
    const ping = interaction.options.getString('ping'), role = interaction.options.getRole('role');
    const hex = interaction.options.getString('color');
    const color = hex && /^#?[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.replace('#', ''), 16) : Colors.brand;
    const content = [ping ? `@${ping}` : '', role ? `<@&${role.id}>` : ''].filter(Boolean).join(' ') || undefined;
    try {
      await channel.send({ content, allowedMentions: { parse: ping ? ['everyone'] : [], roles: role ? [role.id] : [] },
        embeds: [makeEmbed({ color, title: `📢 ${interaction.options.getString('title')}`, description: interaction.options.getString('message').replaceAll('\\n', '\n'),
          footer: tr('Announcement by {0}', interaction.user.tag) })] });
      return interaction.reply({ embeds: [ok(tr('Announcement sent to <#{0}>!', channel.id))], ephemeral: true });
    } catch (e) { return interaction.reply({ embeds: [err(tr('Discord refused: {0}', e.message))], ephemeral: true }); }
  },
};
