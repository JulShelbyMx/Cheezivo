// /game rps | tictactoe | ship | wouldyourather | truthordare   (no storage, in-memory collectors with timeouts)
import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { makeEmbed, Colors, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';
import { randomInt } from 'node:crypto';

const pick = a => a[randomInt(a.length)];
const WYR = () => [
  [tr('Always have to whisper'), tr('Always have to shout')], [tr('Only eat cheese for a year'), tr('Never eat cheese again')],
  [tr('Be able to fly'), tr('Be invisible')], [tr('Live without music'), tr('Live without movies')],
  [tr('Have unlimited free time'), tr('Have unlimited money')], [tr('Know how you die'), tr('Know when you die')],
  [tr('Speak every language'), tr('Play every instrument')], [tr('Always be 10 minutes late'), tr('Always be 20 minutes early')]];
const TOD = () => ({
  truth: [tr('What is your most embarrassing moment?'), tr('What is a secret talent you have?'), tr('What is the last lie you told?'), tr('Which app do you use too much?'), tr('What is your guilty pleasure?')],
  dare: [tr('Send a message using only emojis.'), tr('Change your nickname to "Cheese" for 10 minutes.'), tr('Say something nice about the last person who spoke.'), tr('Post your most-used emoji 5 times.'), tr('Describe your day as a movie trailer.')] });

const RPS = { rock: '🪨', paper: '📄', scissors: '✂️' };
const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };

function tttWinner(b) {
  for (const [a, c, d] of [[0,1,2],[3,4,5],[6,7,8],[0,3,6],[1,4,7],[2,5,8],[0,4,8],[2,4,6]]) if (b[a] && b[a] === b[c] && b[a] === b[d]) return b[a];
  return b.every(Boolean) ? 'draw' : null;
}
const tttRows = (b, over) => [0, 1, 2].map(r => new ActionRowBuilder().addComponents([0, 1, 2].map(c => {
  const i = r * 3 + c;
  return new ButtonBuilder().setCustomId(`ttt:${i}`).setLabel(b[i] ?? '​').setStyle(b[i] === 'X' ? ButtonStyle.Danger : b[i] === 'O' ? ButtonStyle.Primary : ButtonStyle.Secondary).setDisabled(over || !!b[i]);
})));

export default {
  data: new SlashCommandBuilder().setName('game').setDescription('Small games to play with the server').setDMPermission(false)
    .addSubcommand(s => s.setName('rps').setDescription('Rock paper scissors against the bot'))
    .addSubcommand(s => s.setName('tictactoe').setDescription('Tic-tac-toe against another member').addUserOption(o => o.setName('opponent').setDescription('Who do you challenge?').setRequired(true)))
    .addSubcommand(s => s.setName('ship').setDescription('Compatibility between two members')
      .addUserOption(o => o.setName('first').setDescription('First').setRequired(true)).addUserOption(o => o.setName('second').setDescription('Second (default: you)')))
    .addSubcommand(s => s.setName('wouldyourather').setDescription('Would you rather…?'))
    .addSubcommand(s => s.setName('truthordare').setDescription('Truth or dare').addStringOption(o => o.setName('choice').setDescription('Pick one (default: random)').addChoices({ name: 'Truth', value: 'truth' }, { name: 'Dare', value: 'dare' }))),
  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    if (sub === 'ship') {
      const a = interaction.options.getUser('first'), b = interaction.options.getUser('second') ?? interaction.user;
      const [x, y] = [a.id, b.id].sort(); // deterministic, symmetric
      let h = 0; for (const ch of x + y) h = (h * 31 + ch.charCodeAt(0)) % 101;
      return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: `💘 ${a.username} × ${b.username}`, description: `**${h}%**  ${'█'.repeat(Math.round(h / 10))}${'░'.repeat(10 - Math.round(h / 10))}` })] });
    }
    if (sub === 'wouldyourather') { const [x, y] = pick(WYR()); return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: tr('🤔 Would you rather…'), description: `🅰️ ${x}\n\n🅱️ ${y}` })] }); }
    if (sub === 'truthordare') { const c = interaction.options.getString('choice') ?? pick(['truth', 'dare']); return interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, title: c === 'truth' ? tr('🗣️ Truth') : tr('🔥 Dare'), description: pick(TOD()[c]) })] }); }
    const row = (...ids) => new ActionRowBuilder().addComponents(ids.map(i => new ButtonBuilder().setCustomId(`g:${i}`).setLabel(RPS[i]).setStyle(ButtonStyle.Secondary)));
    if (sub === 'rps') {
      const msg = await interaction.reply({ embeds: [makeEmbed({ color: Colors.brand, description: tr('Make your choice!') })], components: [row('rock', 'paper', 'scissors')], fetchReply: true });
      try {
        const p = await msg.awaitMessageComponent({ filter: i => i.user.id === interaction.user.id, time: 30_000 });
        const me = pick(Object.keys(RPS)), you = p.customId.slice(2);
        const res = me === you ? tr('Draw!') : beats[you] === me ? tr('You win! 🎉') : tr('I win! 🧀');
        return p.update({ embeds: [makeEmbed({ color: Colors.brand, description: `${RPS[you]} vs ${RPS[me]}\n**${res}**` })], components: [] });
      } catch { return interaction.editReply({ embeds: [makeEmbed({ color: Colors.warn, description: tr('Timed out.') })], components: [] }).catch(() => {}); }
    }
    // tictactoe
    const opp = interaction.options.getUser('opponent');
    if (opp.bot || opp.id === interaction.user.id) return interaction.reply({ embeds: [err(tr('Pick another human opponent.'))], ephemeral: true });
    const players = { X: interaction.user.id, O: opp.id }, board = Array(9).fill(null); let turn = 'X';
    const head = () => tr('❌ <@{0}> vs ⭕ <@{1}> — turn: <@{2}>', players.X, players.O, players[turn]);
    const msg = await interaction.reply({ content: head(), components: tttRows(board, false), allowedMentions: { users: [opp.id] }, fetchReply: true });
    const col = msg.createMessageComponentCollector({ idle: 60_000, time: 10 * 60_000 });
    col.on('collect', async i => {
      if (i.user.id !== players[turn]) return i.reply({ content: tr('It is not your turn.'), ephemeral: true });
      board[+i.customId.split(':')[1]] = turn;
      const w = tttWinner(board);
      if (w) { col.stop('done'); return i.update({ content: w === 'draw' ? tr('🤝 Draw!') : tr('🏆 <@{0}> wins!', players[w]), components: tttRows(board, true), allowedMentions: { parse: [] } }); }
      turn = turn === 'X' ? 'O' : 'X';
      return i.update({ content: head(), components: tttRows(board, false), allowedMentions: { parse: [] } });
    });
    col.on('end', (_, why) => { if (why !== 'done') interaction.editReply({ content: tr('⌛ Game abandoned.'), components: tttRows(board, true) }).catch(() => {}); });
  },
};
