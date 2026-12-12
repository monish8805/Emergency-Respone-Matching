import { Algorithm, hash, verify } from "@node-rs/argon2";

// Argon2id with the OWASP-recommended minimum cost (19 MiB, 2 passes, 1 lane).
const OPTIONS = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string) => hash(password, OPTIONS);

export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password);
  } catch {
    return false; // a malformed stored hash never authenticates anyone
  }
}

// Verified against when the account does not exist, so "no such user" and "wrong password" take
// the same time and cannot be told apart by timing.
let dummy: Promise<string> | undefined;
export const dummyHash = () => (dummy ??= hashPassword("not-a-real-password-for-timing-only"));
