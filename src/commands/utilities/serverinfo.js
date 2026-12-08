// src/commands/utilities/serverinfo.js
import { SlashCommandBuilder, EmbedBuilder, ChannelType } from 'discord.js';
import { Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const verificationLevels = () => [tr('None'), tr('Low'), tr('Medium'), tr('High'), tr('Very High')];
const boostTiers = () => [tr('No tier'), tr('Tier 1'), tr('Tier 2'), tr('Tier 3')];

export default {
  data: new SlashCommandBuilder()
    .setName('serverinfo')
    .setDescription('Display detailed information about this server'),

  async execute(interaction) {
    const g = interaction.guild;
    await g.fetch().catch(() => {});

    const owner   = await g.fetchOwner().catch(() => null);
    const textChs  = g.channels.cache.filter(c => c.type === ChannelType.GuildText).size;
    const voiceChs = g.channels.cache.filter(c => c.type === ChannelType.GuildVoice).size;
    const catChs   = g.channels.cache.filter(c => c.type === ChannelType.GuildCategory).size;
    const roles    = g.roles.cache.size - 1; // exclude @everyone
    const emojis   = g.emojis.cache.size;
    const stickers = g.stickers.cache.size;

    const onlineMembers = g.members.cache.filter(m => m.presence?.status !== 'offline' && m.presence?.status !== undefined).size;

    const embed = new EmbedBuilder()
      .setColor(Colors.brand)
      .setAuthor({ name: g.name, iconURL: g.iconURL() ?? undefined })
      .setThumbnail(g.iconURL({ size: 256 }) ?? null)
      .setImage(g.bannerURL({ size: 1024 }) ?? null)
      .addFields(
        { name: tr('🆔 Server ID'),       value: g.id,                                                 inline: true  },
        { name: tr('👑 Owner'),           value: owner ? `<@${owner.id}>` : tr('Unknown'),                 inline: true  },
        { name: tr('📅 Created'),         value: `<t:${Math.floor(g.createdTimestamp / 1000)}:D>`,     inline: true  },
        { name: tr('👥 Members'),         value: tr('{0} total', g.memberCount.toLocaleString()),             inline: true  },
        { name: tr('🟢 Online'),          value: onlineMembers > 0 ? `${onlineMembers}` : 'N/A',       inline: true  },
        { name: tr('🤖 Bots'),            value: `${g.members.cache.filter(m => m.user.bot).size}`,    inline: true  },
        { name: tr('💬 Text channels'),   value: `${textChs}`,                                          inline: true  },
        { name: tr('🔊 Voice channels'),  value: `${voiceChs}`,                                         inline: true  },
        { name: tr('📁 Categories'),      value: `${catChs}`,                                           inline: true  },
        { name: tr('🎭 Roles'),           value: `${roles}`,                                             inline: true  },
        { name: tr('😄 Emojis'),          value: `${emojis}`,                                            inline: true  },
        { name: tr('🎨 Stickers'),        value: `${stickers}`,                                          inline: true  },
        { name: tr('🔐 Verification'),    value: verificationLevels()[g.verificationLevel] ?? tr('Unknown'),  inline: true  },
        { name: tr('🚀 Boost tier'),      value: tr('{0} ({1} boosts)', boostTiers()[g.premiumTier], g.premiumSubscriptionCount ?? 0), inline: true },
        { name: tr('🌍 Region'),          value: g.preferredLocale,                                     inline: true  },
      )
      .setFooter({ text: tr('Server info • {0}', g.name) })
      .setTimestamp();

    if (g.description) embed.setDescription(`> ${g.description}`);

    return interaction.reply({ embeds: [embed] });
  },
};
