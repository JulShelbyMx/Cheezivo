// 8ball, coinflip, roll, choose
import { SlashCommandBuilder } from 'discord.js';
import { makeEmbed, Colors, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';
import { randomInt } from 'node:crypto';

const ANSWERS = () => [tr('It is certain.'), tr('Without a doubt.'), tr('Yes, definitely.'), tr('Most likely.'), tr('Signs point to yes.'),
  tr('Ask again later.'), tr('Better not tell you now.'), tr('Cannot predict now.'),
  tr('Don\'t count on it.'), tr('My sources say no.'), tr('Very doubtful.'), tr('Outlook not so good.')];

export const eightball = {
  data: new SlashCommandBuilder().setName('8ball').setDescription('Ask the magic cheese ball a question')
    .addStringOption(o => o.setName('question').setDescription('Your question').setRequired(true).setMaxLength(200)),
  async execute(interaction) {
    const a = ANSWERS();
    return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🎱 Magic cheese ball'), fields: [
      { name: tr('Question'), value: interaction.options.getString('question') },
      { name: tr('Answer'), value: `**${a[randomInt(a.length)]}**` }] })] });
  },
};

export const coinflip = {
  data: new SlashCommandBuilder().setName('coinflip').setDescription('Flip a coin'),
  async execute(interaction) {
    return interaction.reply({ embeds: [makeEmbed({ title: randomInt(2) ? tr('🪙 Heads!') : tr('🪙 Tails!') })] });
  },
};

export const roll = {
  data: new SlashCommandBuilder().setName('roll').setDescription('Roll dice')
    .addIntegerOption(o => o.setName('sides').setDescription('Sides per die (default 6)').setMinValue(2).setMaxValue(1000))
    .addIntegerOption(o => o.setName('count').setDescription('Number of dice (default 1)').setMinValue(1).setMaxValue(20)),
  async execute(interaction) {
    const sides = interaction.options.getInteger('sides') ?? 6;
    const count = interaction.options.getInteger('count') ?? 1;
    const rolls = Array.from({ length: count }, () => randomInt(1, sides + 1));
    return interaction.reply({ embeds: [makeEmbed({ title: tr('🎲 {0}d{1}', count, sides), description: `${rolls.join(' + ')}${count > 1 ? `\n= **${rolls.reduce((a, b) => a + b, 0)}**` : ''}` })] });
  },
};

export const choose = {
  data: new SlashCommandBuilder().setName('choose').setDescription('Let the bot pick between several options')
    .addStringOption(o => o.setName('options').setDescription('Options separated by commas, e.g. pizza, tacos, sushi').setRequired(true).setMaxLength(500)),
  async execute(interaction) {
    const opts = interaction.options.getString('options').split(',').map(s => s.trim()).filter(Boolean);
    if (opts.length < 2) return interaction.reply({ embeds: [err(tr('Give at least two options, separated by commas.'))], ephemeral: true });
    return interaction.reply({ embeds: [makeEmbed({ title: tr('🤔 I choose…'), description: `**${opts[randomInt(opts.length)].slice(0, 200)}**` })] });
  },
};
