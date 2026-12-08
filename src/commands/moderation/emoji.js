// /emoji add | remove | list
import { SlashCommandBuilder, parseEmoji } from 'discord.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder().setName('emoji').setDescription('Manage custom emojis').setDMPermission(false)
    .addSubcommand(s => s.setName('add').setDescription('Add an emoji from another emoji or an image URL')
      .addStringOption(o => o.setName('source').setDescription('A custom emoji (paste it) or an image URL').setRequired(true))
      .addStringOption(o => o.setName('name').setDescription('Name (2-32 chars: letters, digits, _)').setRequired(true).setMinLength(2).setMaxLength(32)))
    .addSubcommand(s => s.setName('remove').setDescription('Delete a custom emoji').addStringOption(o => o.setName('emoji').setDescription('Paste the emoji or its name').setRequired(true)))
    .addSubcommand(s => s.setName('list').setDescription('List this server\'s emojis')),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), g = interaction.guild;
    if (sub === 'list') {
      const all = [...g.emojis.cache.values()];
      return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: tr('😀 Emojis ({0})', all.length), description: all.map(e => e.toString()).join(' ').slice(0, 4000) || tr('No custom emojis.') })] });
    }
    try {
      if (sub === 'add') {
        const name = interaction.options.getString('name');
        if (!/^\w{2,32}$/.test(name)) return interaction.reply({ embeds: [err(tr('Invalid name: letters, digits and _ only.'))], ephemeral: true });
        const src = interaction.options.getString('source').trim(), pe = parseEmoji(src);
        const url = pe?.id ? `https://cdn.discordapp.com/emojis/${pe.id}.${pe.animated ? 'gif' : 'png'}` : (/^https:\/\/\S+$/.test(src) ? src : null);
        if (!url) return interaction.reply({ embeds: [err(tr('Give a custom emoji or an https image URL.'))], ephemeral: true });
        const e = await g.emojis.create({ attachment: url, name, reason: `[${interaction.user.tag}] /emoji` });
        return interaction.reply({ embeds: [ok(tr('Emoji added: {0}', e.toString()))], ephemeral: true });
      }
      const q = interaction.options.getString('emoji').trim(), pe = parseEmoji(q);
      const e = g.emojis.cache.get(pe?.id) ?? g.emojis.cache.find(x => x.name === q);
      if (!e) return interaction.reply({ embeds: [err(tr('Emoji not found on this server.'))], ephemeral: true });
      await e.delete(`[${interaction.user.tag}] /emoji`);
      return interaction.reply({ embeds: [ok(tr('Emoji **{0}** deleted.', e.name))], ephemeral: true });
    } catch (e) { return interaction.reply({ embeds: [err(tr('Discord refused: {0}', e.message))], ephemeral: true }); }
  },
};
