// /autoresponder add | remove | list
import { SlashCommandBuilder } from 'discord.js';
import { Guild, getGuild } from '../../models/index.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const MAX = 25;
export default {
  data: new SlashCommandBuilder().setName('autoresponder').setDescription('Automatic replies to trigger words').setDMPermission(false)
    .addSubcommand(s => s.setName('add').setDescription('Add an auto reply')
      .addStringOption(o => o.setName('trigger').setDescription('Trigger text').setRequired(true).setMaxLength(100))
      .addStringOption(o => o.setName('response').setDescription('Reply').setRequired(true).setMaxLength(1000))
      .addBooleanOption(o => o.setName('exact').setDescription('Whole message must match (default: contains)')))
    .addSubcommand(s => s.setName('remove').setDescription('Remove an auto reply').addStringOption(o => o.setName('trigger').setDescription('Trigger').setRequired(true).setAutocomplete(true)))
    .addSubcommand(s => s.setName('list').setDescription('List auto replies')),
  async autocomplete(interaction) {
    const cfg = await getGuild(interaction.guildId);
    const q = interaction.options.getFocused().toLowerCase();
    return interaction.respond((cfg.autoresponders ?? []).filter(a => a.trigger.includes(q)).slice(0, 25).map(a => ({ name: a.trigger.slice(0, 100), value: a.trigger })));
  },
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), cfg = await getGuild(interaction.guildId);
    const list = cfg.autoresponders ?? [];
    if (sub === 'list') return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: tr('🤖 Auto replies'),
      description: list.length ? list.map(a => `• \`${a.trigger}\` → ${a.response.slice(0, 80)}${a.exact ? ' *(exact)*' : ''}`).join('\n') : tr('None yet. Use `/autoresponder add`.') })] });
    const trig = interaction.options.getString('trigger').toLowerCase().trim();
    if (sub === 'remove') {
      const r = await Guild.updateOne({ guildId: interaction.guildId }, { $pull: { autoresponders: { trigger: trig } } });
      return interaction.reply({ embeds: [r.modifiedCount ? ok(tr('Auto reply removed.')) : err(tr('No such trigger.'))], ephemeral: true });
    }
    if (list.length >= MAX && !list.some(a => a.trigger === trig)) return interaction.reply({ embeds: [err(tr('Limit reached ({0} auto replies).', MAX))], ephemeral: true });
    await Guild.updateOne({ guildId: interaction.guildId }, { $pull: { autoresponders: { trigger: trig } } });
    await Guild.updateOne({ guildId: interaction.guildId }, { $push: { autoresponders: { trigger: trig, response: interaction.options.getString('response'), exact: interaction.options.getBoolean('exact') ?? false } } });
    return interaction.reply({ embeds: [ok(tr('Auto reply saved for `{0}`.', trig))], ephemeral: true });
  },
};
