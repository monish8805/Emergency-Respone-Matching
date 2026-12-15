import { createHash } from "node:crypto";
import { isCategorySlug } from "./categories";
import type { RequestType } from "./types";

export const REQUEST_PREFIX = "request:";
export const RESOURCE_PREFIX = "resource:";

export const USER_PREFIX = "user:";
export const SESSION_PREFIX = "session:";

export const userKey = (id: string) => `${USER_PREFIX}${id}`;
// The pending one-time code of a user who is verifying their email.
export const otpKey = (userId: string) => `otp:${userId}`;
// Maps a (lower-cased) email to its user id. Created with a create-only write, which is what makes
// an email unique. Only the hash is used in the key, so the address is not scattered over key names.
export const emailIndexKey = (email: string) => `useremail:${createHash("sha256").update(email.trim().toLowerCase()).digest("hex")}`;
// "session:<userId>:<sessionId>", so all of one user's sessions can be listed (and revoked) by prefix.
export const sessionKey = (userId: string, sessionId: string) => `${SESSION_PREFIX}${userId}:${sessionId}`;
export const sessionPrefix = (userId: string) => `${SESSION_PREFIX}${userId}:`;
export const throttleKey = (email: string) => `throttle:${createHash("sha256").update(email.trim().toLowerCase()).digest("hex")}`;

export const requestKey = (id: string) => `${REQUEST_PREFIX}${id}`;

// Resources are stored under "resource:<type>:<uuid>", so "resource:water:" lists only the water
// resources and the storage nodes can skip everything else. A resource id is "<type>-<uuid>", which
// carries the type, so a lookup by id alone can still build the key.
export const resourcePrefix = (type: RequestType) => `${RESOURCE_PREFIX}${type}:`;

export const newResourceId = (type: RequestType, uuid: string) => `${type}-${uuid}`;

export function parseResourceId(id: string): { type: RequestType; uuid: string } | null {
  const dash = id.indexOf("-");
  if (dash <= 0 || dash === id.length - 1) return null;
  const type = id.slice(0, dash);
  // Only the shape is checked: a resource of a category that was removed later must still be found.
  return isCategorySlug(type) ? { type, uuid: id.slice(dash + 1) } : null;
}

// The storage key for a resource id. An id that does not carry a valid type maps to a key that
// can never exist, so lookups simply report "not found".
export function resourceKey(id: string): string {
  const parsed = parseResourceId(id);
  return parsed ? `${resourcePrefix(parsed.type)}${parsed.uuid}` : `${RESOURCE_PREFIX}unknown:${id}`;
}
