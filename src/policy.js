'use strict';
// The single allowlist guard used at both edges (inbound events and outbound
// actions). Pure functions over plain data so it is unit-testable.

class PolicyError extends Error {
  constructor(msg) { super(msg); this.code = 'EPOLICY'; }
}

// A "no" whose text is meant for the person who asked. Any other error may
// carry host paths, so guests only learn that something went wrong.
class Refusal extends PolicyError {
  constructor(msg) { super(msg); this.code = 'EREFUSED'; }
}
const publicMessage = (e, actor, L) => (actor?.owner || e.code === 'EREFUSED' ? e.message : L('Something went wrong.', 'Coś poszło nie tak.'));

function createPolicy(cfg) {
  const users = new Set(cfg.allowedUsers);
  const guilds = new Set(cfg.allowedGuilds);
  const denied = new Set(cfg.deniedGuilds);

  const isOwner = id => id === cfg.ownerId;
  const isAllowedUser = id => users.has(id);
  const isAllowedGuild = id => !!id && guilds.has(id) && !denied.has(id);

  return {
    ownerId: cfg.ownerId,
    allowedGuilds: [...guilds].filter(g => !denied.has(g)),
    isOwner,
    isAllowedUser,
    isAllowedGuild,

    // Guests are let in by src/access.js, but only where the owner is heard too.
    acceptPlace: guildId => !guildId || isAllowedGuild(guildId),

    // Owner only. m: { authorId, authorBot, guildId (null for DM) }
    acceptMessage(m) {
      if (m.authorBot) return false;
      if (!isAllowedUser(m.authorId)) return false;
      if (m.guildId) return isAllowedGuild(m.guildId);
      return true; // DM from an allowed user
    },

    // i: { userId, guildId (null for DM) }
    acceptInteraction(i) {
      if (!isAllowedUser(i.userId)) return false;
      if (i.guildId) return isAllowedGuild(i.guildId);
      return true;
    },

    // Outbound target check. t: { guildId } for guild channels,
    // { dmRecipientId } for DM channels. Throws PolicyError.
    assertTarget(t) {
      if (t.guildId) {
        if (!isAllowedGuild(t.guildId)) throw new PolicyError(`guild ${t.guildId} is not on the allowlist`);
        return;
      }
      if (t.dmRecipientId) {
        if (!isAllowedUser(t.dmRecipientId)) throw new PolicyError(`user ${t.dmRecipientId} is not on the allowlist`);
        return;
      }
      throw new PolicyError('target is neither an allowlisted guild channel nor an allowlisted DM');
    },
  };
}

module.exports = { createPolicy, PolicyError, Refusal, publicMessage };
