// src/events/ready.js
import { ActivityType } from 'discord.js';

export default {
  name: 'ready',
  once: true,
  execute(client) {
    console.log(`\n🧀 Cheezivo is online as ${client.user.tag}`);
    console.log(`   ${client.guilds.cache.size} server(s)`);

    client.user.setPresence({
      status: 'online',
      activities: [{ name: '/help', type: ActivityType.Watching }],
    });
  },
};
