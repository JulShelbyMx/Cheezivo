// /server-safe — owner only. Lets the staff of THIS server use /listen and /youtube.
import { SlashCommandBuilder } from 'discord.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { tFor } from '../../utils/lang.js';
import { isOwner } from '../../utils/permissions.js';

export default {
  data: new SlashCommandBuilder()
    .setName('server-safe')
    .setDescription('Allow this server\'s staff to use /listen and /youtube (bot owner only)')
    .setDMPermission(false)
    .addSubcommand(s => s.setName('enable').setDescription('Allow this server\'s staff to use /listen and /youtube'))
    .addSubcommand(s => s.setName('disable').setDescription('Reserve /listen and /youtube for the owner again'))
    .addSubcommand(s => s.setName('status').setDescription('Show the current state and the access rules')),

  async execute(interaction) {
    const T = await tFor(interaction);
    if (!isOwner(interaction.user.id)) return interaction.reply({ embeds: [err(T('perm_owner_only'))], ephemeral: true });
    const cfg = await getGuild(interaction.guildId);
    const sub = interaction.options.getSubcommand();
    if (sub === 'enable' || sub === 'disable') {
      cfg.serverSafe = sub === 'enable';
      await cfg.save();
      return interaction.reply({ embeds: [(cfg.serverSafe ? ok : err)(T(cfg.serverSafe ? 'safe_on' : 'safe_off'))], ephemeral: true });
    }
    return interaction.reply({
      ephemeral: true,
      embeds: [makeEmbed({
        color: Colors.brand, title: T('safe_title'),
        description: `**${cfg.serverSafe ? T('safe_status_on') : T('safe_status_off')}**\n\n${T('safe_rules')}`,
      })],
    });
  },
};
