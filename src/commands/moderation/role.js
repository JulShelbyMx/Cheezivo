// /role add | remove — give or take a role (staff only; respects the role hierarchy)
import { SlashCommandBuilder } from 'discord.js';
import { ok, err } from '../../utils/index.js';
import { isOwner } from '../../utils/permissions.js';
import { tr } from '../../utils/lang.js';

export default {
  data: new SlashCommandBuilder()
    .setName('role')
    .setDescription('Give or remove a role')
    .setDMPermission(false)
    .addSubcommand(s => s.setName('add').setDescription('Give a role to a member')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role to give').setRequired(true))
      .addStringOption(o => o.setName('reason').setDescription('Reason')))
    .addSubcommand(s => s.setName('remove').setDescription('Remove a role from a member')
      .addUserOption(o => o.setName('user').setDescription('Member').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Role to remove').setRequired(true))
      .addStringOption(o => o.setName('reason').setDescription('Reason'))),

  async execute(interaction) {
    await interaction.deferReply({ ephemeral: true });
    const sub = interaction.options.getSubcommand();
    const role = interaction.options.getRole('role');
    const reason = interaction.options.getString('reason') ?? tr('No reason provided');
    const member = await interaction.guild.members.fetch(interaction.options.getUser('user').id).catch(() => null);
    if (!member) return interaction.editReply({ embeds: [err(tr('Member not found.'))] });

    const me = interaction.guild.members.me;
    if (role.id === interaction.guild.id || role.managed) return interaction.editReply({ embeds: [err(tr('This role cannot be given manually (managed or @everyone).'))] });
    if (role.position >= me.roles.highest.position) return interaction.editReply({ embeds: [err(tr('That role is higher than (or equal to) my highest role: I cannot manage it.'))] });
    const bypass = isOwner(interaction.user.id) || interaction.user.id === interaction.guild.ownerId;
    if (!bypass && role.position >= interaction.member.roles.highest.position) return interaction.editReply({ embeds: [err(tr('That role is higher than (or equal to) your highest role.'))] });

    try {
      if (sub === 'add') {
        await member.roles.add(role, `[${interaction.user.tag}] ${reason}`);
        return interaction.editReply({ embeds: [ok(tr('Gave {0} to **{1}**.', `<@&${role.id}>`, member.user.tag))] });
      }
      await member.roles.remove(role, `[${interaction.user.tag}] ${reason}`);
      return interaction.editReply({ embeds: [ok(tr('Removed {0} from **{1}**.', `<@&${role.id}>`, member.user.tag))] });
    } catch (e) {
      return interaction.editReply({ embeds: [err(tr('Discord refused: {0}', e.message))] });
    }
  },
};
