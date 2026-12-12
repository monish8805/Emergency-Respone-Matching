import { sessionKey } from "../keys";
import type { KeyValueStore } from "../store";
import type { Principal, SessionRecord } from "./roles";

// "Is this token's session still alive?" — false after logout, suspension or detected token theft.
// Access tokens are otherwise valid until they expire, so this is what makes revocation immediate.
// cacheMs trades a little freshness for fewer storage reads (a revoked session is honoured for at
// most that long); 0 checks storage on every call.
export function createSessionCheck(
  store: KeyValueStore,
  cacheMs = 0,
  now: () => number = Date.now,
): (principal: Principal) => Promise<boolean> {
  const cache = new Map<string, { active: boolean; at: number }>();
  return async (principal) => {
    const key = sessionKey(principal.sub, principal.sid);
    const hit = cache.get(key);
    if (hit && now() - hit.at < cacheMs) return hit.active;
    const session = await store.get<SessionRecord>(key);
    const active = !!session && !session.revoked && session.expiresAt > now();
    if (cacheMs > 0) {
      if (cache.size > 5000) cache.clear();
      cache.set(key, { active, at: now() });
    }
    return active;
  };
}
