export const ROLES = ["ADMIN", "REQUESTER", "RESOURCE_PROVIDER"] as const;
export type Role = (typeof ROLES)[number];

// What may be chosen at sign-up. ADMIN is never self-service: the first admin is created from a
// secret at deploy time and further admins would be made by an existing admin.
export const SELF_SERVICE_ROLES = ["REQUESTER", "RESOURCE_PROVIDER"] as const;

// What an administrator may set by hand.
export const USER_STATUSES = ["ACTIVE", "SUSPENDED"] as const;
// UNVERIFIED: signed up but has not yet typed the code that was emailed to them. Cannot sign in.
export type UserStatus = (typeof USER_STATUSES)[number] | "UNVERIFIED";

// Who is calling, as proven by a verified access token.
export interface Principal {
  sub: string; // user id
  role: Role;
  sid: string; // session id, so a revoked session stops working
}

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: UserStatus;
  passwordHash: string;
  createdAt: string;
  // E.164 ("+919876543210"). Asked at sign-up and again at every sign-in. Missing on accounts
  // created before phone numbers were collected; those sign in without one.
  phone?: string;
  emailVerifiedAt?: string;
}

// What other users and the API may see of an account. Never the password hash.
export type PublicUser = Omit<UserRecord, "passwordHash">;

export const publicUser = ({ passwordHash: _hash, ...rest }: UserRecord): PublicUser => rest;

// One login. The refresh token is "<userId>.<sessionId>.<secret>"; only a hash of the secret is
// stored, and it changes on every refresh. The previous hash is kept for a few seconds so that two
// refreshes racing each other (a page and a background sync) are told to retry instead of being
// mistaken for token theft.
export interface SessionRecord {
  id: string;
  userId: string;
  refreshHash: string;
  previousHash: string | null;
  rotatedAt: number | null;
  createdAt: number;
  expiresAt: number;
  // The session can never be extended past this, however often it is refreshed.
  absoluteExpiresAt: number;
  revoked: boolean;
  revokedReason?: string;
}
