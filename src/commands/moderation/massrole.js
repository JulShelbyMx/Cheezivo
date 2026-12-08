// /massrole add | remove — give/remove a role to everybody (or humans / bots only)
import { SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { ok, err, warn } from '../../utils/index.js';
import { tr } from '../../utils/lang.js';

const running = new Set();
const targets = (o) => o.addStringOption(x => x.setName('who').setDescription('Who gets it (default: everyone)').addChoices(
  { name: 'Everyone', value: 'all' }, { name: 'Humans only', value: 'humans' }, { name: 'Bots only', value: 'bots' }));

export default {
  data: new SlashCommandBuilder().setName('massrole').setDescription('Give or remove a role for many members at once').setDMPermission(false)
    .addSubcommand(s => targets(s.setName('add').setDescription('Give a role to many members').addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true))))
    .addSubcommand(s => targets(s.setName('remove').setDescription('Remove a role from many members').addRoleOption(o => o.setName('role').setDescription('Role').setRequired(true)))),
  async execute(interaction) {
    const gid = interaction.guildId, sub = interaction.options.getSubcommand();
    const role = interaction.options.getRole('role'), who = interaction.options.getString('who') ?? 'all';
    if (running.has(gid)) return interaction.reply({ embeds: [err(tr('A mass role operation is already running on this server.'))], ephemeral: true });
    const me = interaction.guild.members.me;
    if (role.managed || role.id === gid || role.position >= me.roles.highest.position) return interaction.reply({ embeds: [err(tr('I cannot manage that role (managed, @everyone, or above my highest role).'))], ephemeral: true });
    if (interaction.user.id !== interaction.guild.ownerId && role.position >= interaction.member.roles.highest.position && !(await import('../../utils/permissions.js')).isOwner(interaction.user.id))
      return interaction.reply({ embeds: [err(tr('That role is higher than (or equal to) your highest role.'))], ephemeral: true });
    await interaction.guild.members.fetch();
    const list = [...interaction.guild.members.cache.values()].filter(m => (who === 'all' || (who === 'bots') === m.user.bot) && (sub === 'add' ? !m.roles.cache.has(role.id) : m.roles.cache.has(role.id)));
    if (!list.length) return interaction.reply({ embeds: [warn(tr('Nobody to update.'))], ephemeral: true });
    const msg = await interaction.reply({ ephemeral: true, fetchReply: true, embeds: [warn(tr('{0} {1} for **{2}** member(s)?', sub === 'add' ? tr('Give') : tr('Remove'), `<@&${role.id}>`, list.length))],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('mr:yes').setLabel(tr('Confirm')).setStyle(ButtonStyle.Danger), new ButtonBuilder().setCustomId('mr:no').setLabel(tr('Cancel')).setStyle(ButtonStyle.Secondary))] });
    let p; try { p = await msg.awaitMessageComponent({ filter: i => i.user.id === interaction.user.id, time: 30_000 }); } catch { return interaction.editReply({ embeds: [warn(tr('Timed out: nothing was changed.'))], components: [] }).catch(() => {}); }
    if (p.customId === 'mr:no') return p.update({ embeds: [warn(tr('Cancelled.'))], components: [] });
    await p.update({ embeds: [warn(tr('Working… ({0} members, this can take a while)', list.length))], components: [] });
    running.add(gid); let done = 0, failed = 0;
    try {
      for (const m of list) {
        try { await (sub === 'add' ? m.roles.add(role, '[Cheezivo] /massrole') : m.roles.remove(role, '[Cheezivo] /massrole')); done++; } catch { failed++; }
        await new Promise(r => setTimeout(r, 400));
      }
    } finally { running.delete(gid); }
    return interaction.editReply({ embeds: [ok(tr('Done: {0} updated, {1} failed.', done, failed))] }).catch(() => {});
  },
};
