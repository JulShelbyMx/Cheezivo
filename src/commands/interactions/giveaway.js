// src/commands/interactions/giveaway.js
import {
  SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder,
  ActionRowBuilder, ButtonBuilder, ButtonStyle,
} from 'discord.js';
import { ok, err, makeEmbed, Colors, parseDuration, humanDuration } from '../../utils/index.js';
import { getGuild, Giveaway } from '../../models/index.js';
import { finalizeGiveaway } from '../../handlers/scheduler.js';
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
    .setName('giveaway')
    .setDescription('Manage giveaways')
    .addSubcommand(s => s
      .setName('create')
      .setDescription('Start a new giveaway')
      .addStringOption(o => o.setName('prize').setDescription('What are you giving away?').setRequired(true))
      .addStringOption(o => o.setName('duration').setDescription('Duration (e.g. 1h, 1d, 7d)').setRequired(true))
      .addIntegerOption(o => o.setName('winners').setDescription('Number of winners').setMinValue(1).setMaxValue(20))
      .addRoleOption(o => o.setName('required_role').setDescription('Required role to enter'))
      .addStringOption(o => o.setName('description').setDescription('Extra description')))
    .addSubcommand(s => s
      .setName('end')
      .setDescription('End a giveaway early')
      .addStringOption(o => o.setName('message_id').setDescription('Giveaway message ID').setRequired(true)))
    .addSubcommand(s => s
      .setName('participants')
      .setDescription('List participants of a giveaway')
      .addStringOption(o => o.setName('message_id').setDescription('Giveaway message ID').setRequired(true))),

  async execute(interaction) {
    if (!await hasAdminAccess(interaction)) return interaction.reply({ embeds: [err(tr('You don\'t have permission.'))], ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();

    if (sub === 'create') {
      const prize    = interaction.options.getString('prize');
      const durStr   = interaction.options.getString('duration');
      const winners  = interaction.options.getInteger('winners') ?? 1;
      const reqRole  = interaction.options.getRole('required_role');
      const desc     = interaction.options.getString('description');
      const duration = parseDuration(durStr);
      if (!duration) return interaction.editReply({ embeds: [err(tr('Invalid duration.'))] });
      const endsAt = new Date(Date.now() + duration);

      const embed = new EmbedBuilder()
        .setColor(Colors.brand).setTitle('🎉 ' + prize)
        .setDescription([
          desc || '',
          '',
          tr('**Ends:** <t:{0}:R>', Math.floor(endsAt.getTime() / 1000)),
          tr('**Winners:** {0}', winners),
          tr('**Hosted by:** {0}', interaction.user.toString()),
          reqRole ? tr('**Required role:** <@&{0}>', reqRole.id) : '',
        ].filter(l => l !== undefined).join('\n'))
        .setFooter({ text: tr('Click the button below to enter!') })
        .setTimestamp(endsAt);

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('giveaway_enter').setLabel('🎉 Enter').setStyle(ButtonStyle.Primary)
      );

      const msg = await interaction.channel.send({ embeds: [embed], components: [row] });
      await Giveaway.create({
        guildId: interaction.guild.id, channelId: interaction.channel.id,
        messageId: msg.id, prize, description: desc, winnersCount: winners,
        endsAt, hostedBy: interaction.user.id, participants: [],
        requiredRole: reqRole?.id,
      });

      return interaction.editReply({ embeds: [ok(tr('Giveaway started! Ends <t:{0}:R>', Math.floor(endsAt.getTime() / 1000)))] });
    }

    if (sub === 'end') {
      const messageId = interaction.options.getString('message_id');
      const gw = await Giveaway.findOne({ guildId: interaction.guild.id, messageId });
      if (!gw) return interaction.editReply({ embeds: [err(tr('Giveaway not found.'))] });
      if (gw.ended) return interaction.editReply({ embeds: [err(tr('This giveaway already ended.'))] });
      await finalizeGiveaway(gw, interaction.client);
      return interaction.editReply({ embeds: [ok(tr('Giveaway ended!'))] });
    }

    if (sub === 'participants') {
      const messageId = interaction.options.getString('message_id');
      const gw = await Giveaway.findOne({ guildId: interaction.guild.id, messageId });
      if (!gw) return interaction.editReply({ embeds: [err(tr('Giveaway not found.'))] });
      if (!gw.participants.length) return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('No participants yet.') })] });
      const list = gw.participants.slice(0, 50).map(id => `<@${id}>`).join(', ');
      return interaction.editReply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🎉 Participants ({0})', gw.participants.length), description: list + (gw.participants.length > 50 ? tr('\n...and {0} more', gw.participants.length - 50) : '') })] });
    }
  },

  async handleButton(interaction) {
    const gw = await Giveaway.findOne({ guildId: interaction.guild.id, messageId: interaction.message.id });
    if (!gw || gw.ended) return interaction.reply({ content: tr('This giveaway has ended.'), ephemeral: true });
    if (gw.requiredRole && !interaction.member.roles.cache.has(gw.requiredRole)) {
      return interaction.reply({ content: tr('You need <@&{0}> to enter.', gw.requiredRole), ephemeral: true });
    }
    if (gw.participants.includes(interaction.user.id)) {
      gw.participants = gw.participants.filter(p => p !== interaction.user.id);
      await gw.save();
      return interaction.reply({ content: tr('✅ You have withdrawn from the giveaway.'), ephemeral: true });
    }
    gw.participants.push(interaction.user.id);
    await gw.save();
    return interaction.reply({ content: tr('🎉 You have entered the giveaway! Click again to withdraw.'), ephemeral: true });
  },
};
