// /antialt on | off | status — refuse accounts younger than N days
import { SlashCommandBuilder } from 'discord.js';
import { Guild, getGuild } from '../../models/index.js';
import { makeEmbed, Colors, ok } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder().setName('antialt').setDescription('Block brand-new accounts from joining').setDMPermission(false)
    .addSubcommand(s => s.setName('enable').setDescription('Enable / update the filter')
      .addIntegerOption(o => o.setName('days').setDescription('Minimum account age in days (1-365)').setRequired(true).setMinValue(1).setMaxValue(365))
      .addStringOption(o => o.setName('action').setDescription('What to do (default: kick)').addChoices({ name: 'Kick', value: 'kick' }, { name: 'Ban', value: 'ban' })))
    .addSubcommand(s => s.setName('disable').setDescription('Disable the filter'))
    .addSubcommand(s => s.setName('status').setDescription('Show the current setting')),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand(), gid = interaction.guildId;
    if (sub === 'enable') {
      const minDays = interaction.options.getInteger('days'), action = interaction.options.getString('action') ?? 'kick';
      await Guild.updateOne({ guildId: gid }, { $set: { antialt: { enabled: true, minDays, action } } }, { upsert: true });
      return interaction.reply({ embeds: [ok(tr('Anti-alt enabled: accounts younger than {0} day(s) will be {1}.', minDays, action === 'ban' ? tr('banned') : tr('kicked')))], ephemeral: true });
    }
    if (sub === 'disable') {
      await Guild.updateOne({ guildId: gid }, { $set: { 'antialt.enabled': false } });
      return interaction.reply({ embeds: [ok(tr('Anti-alt disabled.'))], ephemeral: true });
    }
    const a = (await getGuild(gid)).antialt ?? {};
    return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: tr('🛡️ Anti-alt'),
      description: a.enabled ? tr('Enabled: minimum {0} day(s), action: {1}.', a.minDays, a.action) : tr('Disabled.') })] });
  },
};
