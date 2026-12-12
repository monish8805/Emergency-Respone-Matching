#!/usr/bin/env node
// Generates the secrets the auth service needs, as KEY=value lines:
//
//   node scripts/gen-auth-secrets.mjs >> .env        # Docker Compose reads .env (it is git-ignored)
//   node scripts/gen-auth-secrets.mjs --admin-email you@example.org
//
// JWT_PRIVATE_KEY / JWT_PUBLIC_KEY  an Ed25519 key pair (base64 of the PEM). Only the auth service gets the
//                                   private key; every other service verifies tokens with the public one.
// ADMIN_EMAIL / ADMIN_PASSWORD      the first administrator, created once by the auth service at start-up.
// ADMIN_PHONE                       that administrator's phone number (sign-in asks for it). Replace the
//                                   placeholder, or pass --admin-phone +15550100100.
// OTP_SECRET                        keys the stored hashes of the emailed verification codes.
//
// Email delivery (Brevo) is configured separately, with your own account's values, in .env:
//   EMAIL_PROVIDER=brevo  BREVO_API_KEY=...  BREVO_SENDER_EMAIL=<a sender verified in Brevo>
// Without them Compose runs in development mode and prints each code in the auth service's log.
//
// Nothing is hard-coded: every run produces a fresh key pair and a fresh random password.
import { generateKeyPairSync, randomBytes } from "node:crypto";

const flag = (name) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const b64 = (pem) => Buffer.from(pem).toString("base64");

const lines = [
  `JWT_PRIVATE_KEY=${b64(privateKey.export({ type: "pkcs8", format: "pem" }))}`,
  `JWT_PUBLIC_KEY=${b64(publicKey.export({ type: "spki", format: "pem" }))}`,
  `ADMIN_EMAIL=${flag("--admin-email") ?? "admin@emergency.local"}`,
  `ADMIN_PASSWORD=${randomBytes(18).toString("base64url")}`,
  `ADMIN_PHONE=${flag("--admin-phone") ?? "+15555550100"}`,
  `OTP_SECRET=${randomBytes(36).toString("base64url")}`,
];

console.log(lines.join("\n"));
console.error("Generated a new Ed25519 key pair and a random admin password. Keep them secret; never commit them.");
