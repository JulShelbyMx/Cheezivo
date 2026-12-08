// src/commands/interactions/poll.js
import { SlashCommandBuilder, EmbedBuilder } from 'discord.js';
import { makeEmbed, Colors } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('poll')
    .setDescription('Create a poll')
    .addSubcommand(s => s
      .setName('create')
      .setDescription('Create a new poll')
      .addStringOption(o => o.setName('question').setDescription('Your question').setRequired(true))
      .addStringOption(o => o.setName('options').setDescription('Options separated by | (e.g. Yes|No|Maybe). Leave empty for Yes/No.'))
      .addIntegerOption(o => o.setName('duration').setDescription('Auto-close after X minutes').setMinValue(1).setMaxValue(10080))
      .addBooleanOption(o => o.setName('anonymous').setDescription('Hide vote counts until poll ends')))
    .addSubcommand(s => s
      .setName('end')
      .setDescription('End a poll early and show results')
      .addStringOption(o => o.setName('message_id').setDescription('Poll message ID').setRequired(true)))
    .addSubcommand(s => s
      .setName('results')
      .setDescription('Show current results of a poll')
      .addStringOption(o => o.setName('message_id').setDescription('Poll message ID').setRequired(true))),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const numberEmojis = ['1️⃣','2️⃣','3️⃣','4️⃣','5️⃣','6️⃣','7️⃣','8️⃣','9️⃣','🔟'];

    if (sub === 'create') {
      const question = interaction.options.getString('question');
      const rawOpts  = interaction.options.getString('options');
      const duration = interaction.options.getInteger('duration');
      const anon     = interaction.options.getBoolean('anonymous') ?? false;
      const options  = rawOpts ? rawOpts.split('|').map(o => o.trim()).filter(Boolean).slice(0, 10) : ['👍 Yes', '👎 No'];

      const desc = options.map((o, i) => `${numberEmojis[i]}  ${o}`).join('\n');
      const embed = new EmbedBuilder()
        .setColor(Colors.brand).setTitle('📊 ' + question).setDescription(desc)
        .setFooter({ text: tr('Poll by {0}{1}{2}', interaction.user.username, duration ? tr(' · Closes in {0}min', duration) : '', anon ? tr(' · Anonymous') : '') })
        .setTimestamp();

      await interaction.reply({ embeds: [embed] });
      const msg = await interaction.fetchReply();
      for (let i = 0; i < options.length; i++) await msg.react(numberEmojis[i]).catch(() => {});

      if (duration) {
        setTimeout(async () => {
          const fresh = await msg.fetch().catch(() => null);
          if (!fresh) return;
          await showResults(fresh, options, numberEmojis, anon);
        }, duration * 60 * 1000);
      }
      return;
    }

    if (sub === 'end' || sub === 'results') {
      await interaction.deferReply({ ephemeral: true });
      const msgId = interaction.options.getString('message_id');
      const msg = await interaction.channel.messages.fetch(msgId).catch(() => null);
      if (!msg) return interaction.editReply({ content: tr('Message not found in this channel.') });
      const embed = msg.embeds[0];
      if (!embed?.title?.startsWith('📊')) return interaction.editReply({ content: tr('This message does not appear to be a poll.') });

      const lines = embed.description?.split('\n') ?? [];
      const options = lines.map(l => l.replace(/^[1-9]️⃣|🔟\s+/u, '').trim()).filter(Boolean);
      await showResults(msg, options, numberEmojis, false);
      return interaction.editReply({ content: tr('Results shown!') });
    }
  },
};

async function showResults(msg, options, numberEmojis, anon) {
  const results = options.map((opt, i) => ({
    option: opt,
    count: (msg.reactions.cache.get(numberEmojis[i])?.count ?? 1) - 1,
  })).sort((a, b) => b.count - a.count);
  const total = results.reduce((s, r) => s + r.count, 0);
  const bars = results.map(r => {
    const pct = total > 0 ? Math.round((r.count / total) * 100) : 0;
    const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
    return `**${r.option}**\n${bar} ${anon ? '?' : r.count} votes (${anon ? '?' : pct + '%'})`;
  }).join('\n\n');
  const embed = new EmbedBuilder()
    .setColor(Colors.brand).setTitle(tr('📊 Poll Results'))
    .setDescription(bars + (total === 0 ? tr('\n\n*No votes yet.*') : ''))
    .setFooter({ text: tr('Total votes: {0}', total) }).setTimestamp();
  await msg.reply({ embeds: [embed] }).catch(() => {});
}
