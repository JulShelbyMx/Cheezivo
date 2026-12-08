// /verification setup | disable — button verification panel that grants a role
import { SlashCommandBuilder, ChannelType, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { Guild, getGuild } from '../../models/index.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder().setName('verification').setDescription('Button verification: members click to get a role').setDMPermission(false)
    .addSubcommand(s => s.setName('setup').setDescription('Post the verification panel')
      .addRoleOption(o => o.setName('role').setDescription('Role given after verification').setRequired(true))
      .addChannelOption(o => o.setName('channel').setDescription('Channel for the panel (default: here)').addChannelTypes(ChannelType.GuildText))
      .addStringOption(o => o.setName('text').setDescription('Custom panel text').setMaxLength(1000)))
    .addSubcommand(s => s.setName('disable').setDescription('Disable verification')),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'disable') {
      await Guild.updateOne({ guildId: interaction.guildId }, { $set: { verification: {} } });
      return interaction.reply({ embeds: [ok(tr('Verification disabled. Old panel buttons no longer work.'))], ephemeral: true });
    }
    const role = interaction.options.getRole('role'), channel = interaction.options.getChannel('channel') ?? interaction.channel;
    const me = interaction.guild.members.me;
    if (role.managed || role.id === interaction.guildId || role.position >= me.roles.highest.position)
      return interaction.reply({ embeds: [err(tr('I cannot manage that role (managed, @everyone, or above my highest role).'))], ephemeral: true });
    try {
      const msg = await channel.send({
        embeds: [makeEmbed({ color: Colors.brand, title: tr('✅ Verification'), description: interaction.options.getString('text') ?? tr('Click the button below to verify yourself and unlock the server.') })],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('verify_btn').setLabel(tr('Verify')).setEmoji('🧀').setStyle(ButtonStyle.Success))],
      });
      await Guild.updateOne({ guildId: interaction.guildId }, { $set: { verification: { roleId: role.id, channelId: channel.id, messageId: msg.id } } }, { upsert: true });
      return interaction.reply({ embeds: [ok(tr('Verification panel posted in <#{0}>.', channel.id))], ephemeral: true });
    } catch (e) { return interaction.reply({ embeds: [err(tr('Discord refused: {0}', e.message))], ephemeral: true }); }
  },
  async handleButton(interaction) {
    const cfg = await getGuild(interaction.guildId);
    const v = cfg.verification;
    if (!v?.roleId || v.messageId !== interaction.message.id) return interaction.reply({ embeds: [err(tr('This verification panel is no longer active.'))], ephemeral: true });
    if (interaction.member.roles.cache.has(v.roleId)) return interaction.reply({ embeds: [ok(tr('You are already verified!'))], ephemeral: true });
    try {
      await interaction.member.roles.add(v.roleId, '[Cheezivo] verification');
      return interaction.reply({ embeds: [ok(tr('You are verified. Welcome! 🧀'))], ephemeral: true });
    } catch { return interaction.reply({ embeds: [err(tr('I could not give you the role. Ask a moderator.'))], ephemeral: true }); }
  },
};
