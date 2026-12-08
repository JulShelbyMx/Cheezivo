// src/commands/utilities/timezone_list.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const TIMEZONES = [
  // Europe
  { offset: 'UTC+0',    iana: 'Europe/London',      cities: 'London, Lisbon, Reykjavik, Accra'           },
  { offset: 'UTC+1',    iana: 'Europe/Paris',        cities: 'Paris, Berlin, Rome, Madrid, Amsterdam'     },
  { offset: 'UTC+2',    iana: 'Europe/Athens',       cities: 'Athens, Cairo, Helsinki, Kyiv, Bucharest'   },
  { offset: 'UTC+3',    iana: 'Europe/Moscow',       cities: 'Moscow, Istanbul, Riyadh, Nairobi'          },
  // Asia
  { offset: 'UTC+4',    iana: 'Asia/Dubai',          cities: 'Dubai, Abu Dhabi, Baku, Tbilisi'            },
  { offset: 'UTC+4:30', iana: 'Asia/Kabul',          cities: 'Kabul'                                      },
  { offset: 'UTC+5',    iana: 'Asia/Karachi',        cities: 'Karachi, Tashkent, Yekaterinburg'           },
  { offset: 'UTC+5:30', iana: 'Asia/Kolkata',        cities: 'Mumbai, New Delhi, Kolkata, Chennai'        },
  { offset: 'UTC+5:45', iana: 'Asia/Kathmandu',      cities: 'Kathmandu'                                  },
  { offset: 'UTC+6',    iana: 'Asia/Dhaka',          cities: 'Dhaka, Almaty, Omsk'                        },
  { offset: 'UTC+7',    iana: 'Asia/Bangkok',        cities: 'Bangkok, Jakarta, Ho Chi Minh, Hanoi'       },
  { offset: 'UTC+8',    iana: 'Asia/Singapore',      cities: 'Beijing, Singapore, Hong Kong, Perth, Taipei'},
  { offset: 'UTC+9',    iana: 'Asia/Tokyo',          cities: 'Tokyo, Seoul, Osaka, Sapporo'               },
  { offset: 'UTC+9:30', iana: 'Australia/Darwin',    cities: 'Darwin, Adelaide'                           },
  { offset: 'UTC+10',   iana: 'Australia/Sydney',    cities: 'Sydney, Melbourne, Brisbane, Canberra'      },
  { offset: 'UTC+11',   iana: 'Pacific/Noumea',      cities: 'Noumea, Solomon Islands'                    },
  { offset: 'UTC+12',   iana: 'Pacific/Auckland',    cities: 'Auckland, Wellington, Fiji'                 },
  // Americas
  { offset: 'UTC-3',    iana: 'America/Sao_Paulo',   cities: 'São Paulo, Buenos Aires, Montevideo'        },
  { offset: 'UTC-4',    iana: 'America/Halifax',     cities: 'Halifax, Caracas, La Paz'                   },
  { offset: 'UTC-5',    iana: 'America/New_York',    cities: 'New York, Toronto, Miami, Bogotá, Lima'     },
  { offset: 'UTC-6',    iana: 'America/Chicago',     cities: 'Chicago, Dallas, Mexico City, Guatemala City'},
  { offset: 'UTC-7',    iana: 'America/Denver',      cities: 'Denver, Phoenix, Calgary'                   },
  { offset: 'UTC-8',    iana: 'America/Los_Angeles', cities: 'Los Angeles, Vancouver, Seattle, San Francisco'},
  { offset: 'UTC-9',    iana: 'America/Anchorage',   cities: 'Anchorage, Juneau'                          },
  { offset: 'UTC-10',   iana: 'Pacific/Honolulu',    cities: 'Honolulu, Hawaii'                           },
];

export default {
  data: new SlashCommandBuilder()
    .setName('timezone-list')
    .setDescription('Show all available timezones and their cities'),

  async execute(interaction) {
    const now = new Date();

    const lines = TIMEZONES.map(tz => {
      let localTime = '';
      try {
        localTime = now.toLocaleTimeString('en-GB', {
          timeZone: tz.iana,
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        });
      } catch {}
      return `\`${tz.offset.padEnd(8)}\` **${localTime}** — ${tz.cities}`;
    });

    // Split into two embeds (Discord 4096 char limit)
    const half = Math.ceil(lines.length / 2);
    const page1 = lines.slice(0, half);
    const page2 = lines.slice(half);

    const embed1 = new EmbedBuilder()
      .setColor(Colors.brand)
      .setTitle(tr('🌍 Timezone List (1/2)'))
      .setDescription(page1.join('\n'))
      .setFooter({ text: tr('Set your timezone with /config timezone') });

    const embed2 = new EmbedBuilder()
      .setColor(Colors.brand)
      .setTitle(tr('🌏 Timezone List (2/2)'))
      .setDescription(page2.join('\n'))
      .setFooter({ text: tr('Times shown are current local time • /reminder set supports inline UTC offset: "20/03/2026 23:33 UTC+1"') });

    await interaction.reply({ embeds: [embed1, embed2], ephemeral: true });
  },
};
