// /leave — make the bot leave this server (server Administrators / bot owner). The bot owner can also name another server.
import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { warn, ok, err } from '../../utils/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Make the bot leave this server')
    .addStringOption(o => o.setName('server_id').setDescription('Bot owner only: ID of another server to leave')),

  async execute(interaction) {
    const other = interaction.options.getString('server_id');
    if (other && !isOwner(interaction.user.id)) return interaction.reply({ embeds: [err(tr('🔒 This command is reserved for the bot owner.'))], ephemeral: true });
    const guild = other ? interaction.client.guilds.cache.get(other) : interaction.guild;
    if (!guild) return interaction.reply({ embeds: [err(tr('Server not found (the bot is not in it).'))], ephemeral: true });

    const msg = await interaction.reply({ ephemeral: true, fetchReply: true,
      embeds: [warn(tr('Make me leave **{0}**? Your settings and backups are kept, so you can re-invite me later.', guild.name))],
      components: [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('leave:yes').setLabel(tr('Yes, leave')).setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('leave:no').setLabel(tr('Cancel')).setStyle(ButtonStyle.Secondary))] });
    try {
      const p = await msg.awaitMessageComponent({ filter: i => i.user.id === interaction.user.id, time: 30_000 });
      if (p.customId === 'leave:no') return p.update({ embeds: [warn(tr('Cancelled.'))], components: [] });
      await p.update({ embeds: [ok(tr('Goodbye! 👋 I left **{0}**.', guild.name))], components: [] });
      await guild.leave();
    } catch {
      interaction.editReply({ embeds: [warn(tr('Timed out: I stay.'))], components: [] }).catch(() => {});
    }
  },
};
