// One participant identity per membership in a given room. A token refresh,
// reconnect or second tab uses the same identity. Leaving the group retires
// it even if the group is rejoined before the provider receives the removal.
const generationPrefix = /^lg-member:[0-9]+:/;

export function roomIdentity(userId: string, generation = 0) {
  return generation || generationPrefix.test(userId) ? `lg-member:${generation}:${userId}` : userId;
}

// For display only. Authorization and removal always match the full identity.
export function displayUserId(identity: string) {
  return identity.replace(generationPrefix, "");
}
