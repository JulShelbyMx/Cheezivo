// userinfo, roleinfo, channelinfo, membercount
import { SlashCommandBuilder, ChannelType } from 'discord.js';
import { makeEmbed, Colors, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const ts = (d) => (d ? `<t:${Math.floor(new Date(d).getTime() / 1000)}:F> (<t:${Math.floor(new Date(d).getTime() / 1000)}:R>)` : '—');
const CH_TYPES = () => ({ [ChannelType.GuildText]: tr('Text'), [ChannelType.GuildVoice]: tr('Voice'), [ChannelType.GuildCategory]: tr('Category'),
  [ChannelType.GuildAnnouncement]: tr('Announcement'), [ChannelType.GuildStageVoice]: tr('Stage'), [ChannelType.GuildForum]: tr('Forum'), [ChannelType.GuildMedia]: tr('Media') });

export const userinfo = {
  data: new SlashCommandBuilder().setName('userinfo').setDescription('Show information about a member')
    .addUserOption(o => o.setName('user').setDescription('Member (default: you)')),
  async execute(interaction) {
    const user = interaction.options.getUser('user') ?? interaction.user;
    await user.fetch().catch(() => {});
    const member = interaction.inGuild() ? await interaction.guild.members.fetch(user.id).catch(() => null) : null;
    const roles = member ? [...member.roles.cache.values()].filter(r => r.id !== interaction.guild.id).sort((a, b) => b.position - a.position) : [];
    const embed = makeEmbed({
      color: member?.displayColor || Colors.brand,
      title: `${user.bot ? '🤖' : '👤'} ${user.tag}`,
      thumbnail: (member ?? user).displayAvatarURL({ size: 256 }),
      image: user.bannerURL?.({ size: 512 }),
      fields: [
        { name: tr('🆔 ID'), value: user.id, inline: true },
        { name: tr('📅 Account created'), value: ts(user.createdAt), inline: false },
        ...(member ? [
          { name: tr('📥 Joined the server'), value: ts(member.joinedAt), inline: false },
          { name: tr('🏷️ Nickname'), value: member.nickname ?? '—', inline: true },
          { name: tr('🎭 Roles ({0})', roles.length), value: roles.slice(0, 15).map(r => `<@&${r.id}>`).join(' ') + (roles.length > 15 ? ` +${roles.length - 15}` : '') || '—' },
        ] : []),
      ],
    });
    return interaction.reply({ embeds: [embed] });
  },
};

export const roleinfo = {
  data: new SlashCommandBuilder().setName('roleinfo').setDescription('Show information about a role').setDMPermission(false)
    .addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)),
  async execute(interaction) {
    const role = interaction.options.getRole('role');
    const perms = role.permissions.toArray();
    return interaction.reply({ embeds: [makeEmbed({
      color: role.color || Colors.brand, title: `🎭 ${role.name}`,
      fields: [
        { name: tr('🆔 ID'), value: role.id, inline: true },
        { name: tr('🎨 Color'), value: role.hexColor, inline: true },
        { name: tr('👥 Members'), value: String(role.members.size), inline: true },
        { name: tr('📌 Position'), value: String(role.position), inline: true },
        { name: tr('🔔 Mentionable'), value: role.mentionable ? '✅' : '❌', inline: true },
        { name: tr('📋 Displayed separately'), value: role.hoist ? '✅' : '❌', inline: true },
        { name: tr('📅 Created'), value: ts(role.createdAt) },
        { name: tr('🔑 Key permissions'), value: perms.includes('Administrator') ? '**Administrator**' : (perms.slice(0, 12).join(', ') + (perms.length > 12 ? ` +${perms.length - 12}` : '') || '—') },
      ],
    })] });
  },
};

export const channelinfo = {
  data: new SlashCommandBuilder().setName('channelinfo').setDescription('Show information about a channel').setDMPermission(false)
    .addChannelOption(o => o.setName('channel').setDescription('Channel (default: this one)')),
  async execute(interaction) {
    const c = interaction.options.getChannel('channel') ?? interaction.channel;
    return interaction.reply({ embeds: [makeEmbed({
      title: `#${c.name}`,
      fields: [
        { name: tr('🆔 ID'), value: c.id, inline: true },
        { name: tr('Type'), value: CH_TYPES()[c.type] ?? String(c.type), inline: true },
        { name: tr('📁 Category'), value: c.parent?.name ?? '—', inline: true },
        { name: tr('📅 Created'), value: ts(c.createdAt) },
        ...(c.topic ? [{ name: tr('📝 Topic'), value: c.topic.slice(0, 1000) }] : []),
        ...(c.rateLimitPerUser ? [{ name: tr('🐢 Slowmode'), value: `${c.rateLimitPerUser}s`, inline: true }] : []),
        ...(c.nsfw ? [{ name: '🔞 NSFW', value: '✅', inline: true }] : []),
      ],
    })] });
  },
};

export const membercount = {
  data: new SlashCommandBuilder().setName('membercount').setDescription('Show how many members the server has').setDMPermission(false),
  async execute(interaction) {
    const g = interaction.guild;
    await g.members.fetch().catch(() => {});
    const bots = g.members.cache.filter(m => m.user.bot).size;
    return interaction.reply({ embeds: [makeEmbed({
      title: tr('👥 {0} — members', g.name), thumbnail: g.iconURL({ size: 256 }),
      description: `**${g.memberCount.toLocaleString()}**`,
      fields: [{ name: tr('🧑 Humans'), value: String(g.memberCount - bots), inline: true }, { name: tr('🤖 Bots'), value: String(bots), inline: true }],
    })] });
  },
};
