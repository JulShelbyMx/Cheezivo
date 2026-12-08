// src/events/reactionRoles.js — handles emoji reactions for RR
import { handleRRReaction } from '../handlers/reactionRoles.js';

const reactionAdd = {
  name: 'messageReactionAdd',
  async execute(reaction, user) {
    if (user.bot) return;
    // Fetch partial reactions
    if (reaction.partial) {
      await reaction.fetch().catch(() => {});
    }
    if (reaction.message.partial) {
      await reaction.message.fetch().catch(() => {});
    }
    await handleRRReaction(reaction, user, true);
  },
};

const reactionRemove = {
  name: 'messageReactionRemove',
  async execute(reaction, user) {
    if (user.bot) return;
    if (reaction.partial) {
      await reaction.fetch().catch(() => {});
    }
    if (reaction.message.partial) {
      await reaction.message.fetch().catch(() => {});
    }
    await handleRRReaction(reaction, user, false);
  },
};

export default [reactionAdd, reactionRemove];
