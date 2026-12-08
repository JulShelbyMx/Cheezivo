// src/commands/moderation/mute.js
import { logEventOn } from '../../utils/logEvents.js';
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { ok, err, makeEmbed, Colors, parseDuration, humanDuration } from '../../utils/index.js';
import { getGuild } from '../../models/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

async function hasAdminAccess(interaction) {
  if (isOwner(interaction.user.id)) return true;
  if (interaction.memberPermissions.has('ModerateMembers')) return true;
  const cfg = await getGuild(interaction.guild.id);
  return (cfg.adminRoles ?? []).some(r => interaction.member.roles.cache.has(r));
}

export default {
  data: new SlashCommandBuilder()
    .setName('mute')
    .setDescription('Timeout (mute) a member')
    .addUserOption(o => o.setName('user').setDescription('Member to mute').setRequired(true))
    .addStringOption(o => o.setName('duration').setDescription('Duration (e.g. 10m, 1h, 1d) — max 28 days').setRequired(true))
    .addStringOption(o => o.setName('reason').setDescription('Reason')),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const target  = interaction.options.getUser('user');
    const durStr  = interaction.options.getString('duration');
    const reason  = interaction.options.getString('reason') ?? 'No reason provided';
    const duration = parseDuration(durStr);
    if (!duration) return interaction.editReply({ embeds: [err(tr('Invalid duration. Use formats like `10m`, `1h`, `7d`.'))] });
    if (duration > 28 * 24 * 60 * 60 * 1000) return interaction.editReply({ embeds: [err(tr('Maximum timeout is 28 days.'))] });
    const member = await interaction.guild.members.fetch(target.id).catch(() => null);
    if (!member) return interaction.editReply({ embeds: [err(tr('Member not found.'))] });
    if (!member.moderatable) return interaction.editReply({ embeds: [err(tr('I can\'t timeout this member.'))] });
    await member.timeout(duration, `[${interaction.user.tag}] ${reason}`);

    const cfg = await getGuild(interaction.guild.id);
    if (logEventOn(cfg, 'memberTimeout')) {
      const ch = interaction.guild.channels.cache.get(cfg.logs.channelId);
      if (ch) await ch.send({ embeds: [makeEmbed({ color: Colors.warn, title: tr('🔇 Member Muted'), fields: [
        { name: tr('User'),      value: target.tag, inline: true },
        { name: tr('Moderator'), value: interaction.user.tag, inline: true },
        { name: tr('Duration'),  value: humanDuration(duration), inline: true },
        { name: tr('Reason'),    value: reason },
      ]})] }).catch(() => {});
    }

    return interaction.editReply({ embeds: [ok(tr('**{0}** muted for **{1}**.\nReason: {2}', target.tag, humanDuration(duration), reason))] });
  },
};
