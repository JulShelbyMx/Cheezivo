// src/handlers/joinCard.js — the "Thanks for adding Cheezivo" message sent when the bot joins a server.
import { ActionRowBuilder, StringSelectMenuBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { makeEmbed, Colors } from '../utils/index.js';
import { tr, runWithLang } from '../utils/lang.js';
import { SUPPORTED_LANGUAGES } from '../locales/index.js';

/** Invite URL built from the live application id (so it is always the right bot). */
export const inviteUrl = (client) =>
  process.env.INVITE_URL
  || `https://discord.com/oauth2/authorize?client_id=${client.user.id}&permissions=8&scope=bot%20applications.commands`;

export function linkButtons(client) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(tr('Invite Cheezivo')).setEmoji('🧀').setURL(inviteUrl(client)),
  );
  if (process.env.SUPPORT_URL) row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(tr('Support server')).setEmoji('💬').setURL(process.env.SUPPORT_URL));
  if (process.env.WEBSITE_URL) row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(tr('Website')).setEmoji('🌐').setURL(process.env.WEBSITE_URL));
  return row;
}

/** Builds the embed + components in the given language. */
export function buildJoinMessage(client, lang = 'EN', { changedTo = null } = {}) {
  return runWithLang(lang, () => {
    const embed = makeEmbed({
      color: Colors.brand,
      title: tr('🧀 Thanks for adding Cheezivo!'),
      description: tr('**Cheezivo** is an all-in-one Discord bot: moderation, welcome, leveling, logs, backups and much more.\n\nUse `/setup` to configure everything from a simple interface, or `/help` to explore every command.'),
      thumbnail: client.user.displayAvatarURL({ size: 256 }),
      fields: [
        { name: tr('What can Cheezivo do?'), value: [
          tr('👋 Welcome & goodbye messages, auto-roles'),
          tr('🛡️ Moderation, auto-mod & anti-raid'),
          tr('⭐ Leveling, XP & leaderboards'),
          tr('🎫 Tickets, giveaways, polls & reaction roles'),
          tr('💾 Server backups, cloning & restore'),
          tr('📜 Logs, reminders & suggestions'),
        ].join('\n') },
        { name: tr('🌐 Language'), value: changedTo
            ? tr('Language set to **{0}**. You can change it again below or with `/config language`.', changedTo)
            : tr('Pick your server\'s language below (English by default). Only members with **Manage Server** can change it.') },
      ],
      footer: tr('Cheezivo • the cheesy all-in-one bot'),
    });
    const select = new StringSelectMenuBuilder()
      .setCustomId('join_lang')
      .setPlaceholder(tr('🌐 Choose a language'))
      .addOptions(SUPPORTED_LANGUAGES.map(l => ({ label: l.label.replace(/^\S+\s/, ''), emoji: l.label.split(' ')[0], value: l.code, default: l.code === lang })));
    return { embeds: [embed], components: [new ActionRowBuilder().addComponents(select), linkButtons(client)] };
  });
}
