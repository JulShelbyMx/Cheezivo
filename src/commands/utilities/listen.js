// /listen play | next | stop | pause | resume | queue | nowplaying | loop | shuffle | remove
import { SlashCommandBuilder } from 'discord.js';
import { makeEmbed, Colors, ok, err } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';
import { SOURCES, MusicError, enqueue, getState, destroy, skip, back, clearQueue, pause, resume, setLoop, shuffle, removeAt, nowPlayingEmbed, fmt, musicLimits } from '../../handlers/music.js';
import { AudioPlayerStatus } from '@discordjs/voice';

export default {
  data: new SlashCommandBuilder().setName('listen').setDescription('Play music from YouTube in your voice channel').setDMPermission(false)
    .addSubcommand(s => s.setName('play').setDescription('Play a song or a playlist (YouTube link or search words)')
      .addStringOption(o => o.setName('query').setDescription('YouTube video/playlist link or words to search').setRequired(true).setMaxLength(200)))
    .addSubcommand(s => s.setName('next').setDescription('Skip to the next song'))
    .addSubcommand(s => s.setName('back').setDescription('Go back to the previous song'))
    .addSubcommand(s => s.setName('clear').setDescription('Empty the queue (the current song keeps playing)'))
    .addSubcommand(s => s.setName('stop').setDescription('Stop the music, clear the queue and leave'))
    .addSubcommand(s => s.setName('pause').setDescription('Pause the music'))
    .addSubcommand(s => s.setName('resume').setDescription('Resume the music'))
    .addSubcommand(s => s.setName('queue').setDescription('Show the queue'))
    .addSubcommand(s => s.setName('nowplaying').setDescription('Show the current song'))
    .addSubcommand(s => s.setName('loop').setDescription('Repeat the current song or the whole queue')
      .addStringOption(o => o.setName('mode').setDescription('Loop mode').setRequired(true).addChoices({ name: 'Off', value: 'off' }, { name: 'Current song', value: 'track' }, { name: 'Whole queue', value: 'queue' })))
    .addSubcommand(s => s.setName('shuffle').setDescription('Shuffle the queue'))
    .addSubcommand(s => s.setName('remove').setDescription('Remove a song from the queue')
      .addIntegerOption(o => o.setName('position').setDescription('Position in /listen queue').setRequired(true).setMinValue(1).setMaxValue(100))),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const voice = interaction.member?.voice?.channel;
    const reply = (e, eph = true) => interaction.reply({ embeds: [e], ephemeral: eph });

    if (sub === 'play') {
      if (!voice) return reply(err(tr('Join a voice channel first.')));
      const existing = getState(interaction.guildId);
      if (existing && existing.channelId !== voice.id) return reply(err(tr('I am already playing in <#{0}>. Join that channel or stop the music first.', existing.channelId)));
      await interaction.deferReply();
      try {
        const { tracks, playlist, raw, url } = await SOURCES.youtube.resolve(interaction.options.getString('query').trim());
        for (const t of tracks) t.requestedBy = interaction.user.id;
        const { position, added } = await enqueue({ client: interaction.client, guild: interaction.guild, voiceChannel: voice, textChannelId: interaction.channelId, tracks,
          feed: playlist && raw >= musicLimits().queue ? (n) => ({ url, next: n < tracks.length ? tracks[n].idx : raw + 1, done: false, loading: false, requestedBy: interaction.user.id }) : null });
        const first = tracks[0];
        const msg = playlist
          ? tr('📃 Playlist **{0}**: {1} song(s) added.', playlist, added) + (raw >= musicLimits().queue ? ' ' + tr('The rest of the playlist loads automatically while it plays.') : '') + (position === 0 ? ' ' + tr('Starting now!') : '')
          : position === 0 ? tr('Starting **{0}**…', first.title) : tr('Added to the queue (#{0}): **{1}** ({2})', position, first.title, fmt(first.duration));
        return interaction.editReply({ embeds: [ok(msg)], allowedMentions: { parse: [] } });
      } catch (e) {
        if (!(e instanceof MusicError)) console.error('[Listen]', e);
        return interaction.editReply({ embeds: [err(e instanceof MusicError ? e.message : tr('Something went wrong while starting the music.'))] });
      }
    }

    const s = getState(interaction.guildId);
    if (!s) return reply(err(tr('Nothing is playing. Start with `/listen play`.')));
    if (sub === 'queue' || sub === 'nowplaying') {
      if (sub === 'nowplaying') return interaction.reply({ embeds: [s.current ? nowPlayingEmbed(s.current) : makeEmbed({ color: Colors.brand, description: tr('Nothing is playing right now.') })], ephemeral: true });
      const lines = s.queue.slice(0, 15).map((t, i) => `**${i + 1}.** ${t.title.slice(0, 70)} (${fmt(t.duration)})`);
      return interaction.reply({ ephemeral: true, embeds: [makeEmbed({ color: Colors.brand, title: tr('🎶 Queue'),
        description: (s.current ? `▶️ **${s.current.title.slice(0, 80)}**\n\n` : '') + (lines.join('\n') || tr('The queue is empty.')) + (s.queue.length > 15 ? `\n… +${s.queue.length - 15}` : ''),
        footer: `${tr('Loop')}: ${s.loop} · ${s.queue.length}/${musicLimits().queue}` })] });
    }
    // Controls: only people in the bot's voice channel
    if (voice?.id !== s.channelId) return reply(err(tr('Join my voice channel (<#{0}>) to control the music.', s.channelId)));

    if (sub === 'next') return reply(skip(s) ? ok(tr('⏭️ Skipped.')) : err(tr('Nothing to skip.')), false);
    if (sub === 'back') return reply(back(s) ? ok(tr('⏮️ Going back.')) : err(tr('There is no previous song.')), false);
    if (sub === 'clear') { const n = clearQueue(s); return reply(n ? ok(tr('🧹 Queue cleared ({0} songs removed).', n)) : err(tr('The queue is already empty.')), false); }
    if (sub === 'stop') { destroy(interaction.guildId); return reply(ok(tr('⏹️ Music stopped.')), false); }
    if (sub === 'pause') { return reply(s.player.state.status === AudioPlayerStatus.Playing && pause(s) ? ok(tr('⏸️ Paused.')) : err(tr('Nothing to pause.')), false); }
    if (sub === 'resume') { return reply(s.player.state.status === AudioPlayerStatus.Paused && resume(s) ? ok(tr('▶️ Resumed.')) : err(tr('Nothing is paused.')), false); }
    if (sub === 'loop') { const m = interaction.options.getString('mode'); setLoop(s, m); return reply(ok(tr('🔁 Loop: **{0}**', m)), false); }
    if (sub === 'shuffle') { shuffle(s); return reply(ok(tr('🔀 Queue shuffled.')), false); }
    if (sub === 'remove') { const t = removeAt(s, interaction.options.getInteger('position')); return reply(t ? ok(tr('Removed **{0}**.', t.title)) : err(tr('No song at that position.')), false); }
  },
};
