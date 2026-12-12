import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { otpKey, type KeyValueStore } from "@emergency/shared";

// One-time codes sent by email: to verify an address at sign-up, and to reset a forgotten password.
//
// A six-digit code has only a million values, so it is never stored: only an HMAC of it under a
// server secret (OTP_SECRET), which an attacker who reads the database cannot reverse offline. Online
// guessing is stopped by the attempt limit (a code dies after MAX_ATTEMPTS wrong tries), the short
// lifetime and the resend limits below.

export interface OtpRecord {
  codeHash: string;
  expiresAt: number;
  attempts: number;
  // Resend limits: at most MAX_SENDS_PER_HOUR codes an hour, at least RESEND_COOLDOWN_MS apart.
  sentAt: number;
  sends: number;
  sendsWindowStart: number;
}

export interface OtpSettings {
  secret: string;
  ttlMs: number;
  maxAttempts: number;
  resendCooldownMs: number;
  maxSendsPerHour: number;
  now: () => number;
}

export const DEFAULT_OTP_SETTINGS = {
  ttlMs: 10 * 60_000,
  maxAttempts: 5,
  resendCooldownMs: 20_000,
  maxSendsPerHour: 5,
};

export type VerifyOutcome = "ok" | "wrong" | "expired" | "locked";

export class OtpService {
  constructor(
    private readonly store: KeyValueStore,
    private readonly settings: OtpSettings,
  ) {}

  private hash(userId: string, code: string): string {
    return createHmac("sha256", this.settings.secret).update(`${userId}:${code}`).digest("hex");
  }

  static newCode(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, "0");
  }

  // Seconds the caller must still wait before another code may be sent (0 = may send now).
  async waitSeconds(userId: string): Promise<number> {
    const rec = await this.store.get<OtpRecord>(otpKey(userId));
    if (!rec) return 0;
    const { now, resendCooldownMs, maxSendsPerHour } = this.settings;
    const t = now();
    const coolingDown = Math.max(0, rec.sentAt + resendCooldownMs - t);
    const capped = t - rec.sendsWindowStart < 3_600_000 && rec.sends >= maxSendsPerHour;
    return Math.ceil(Math.max(coolingDown, capped ? rec.sendsWindowStart + 3_600_000 - t : 0) / 1000);
  }

  // Creates a fresh code (replacing any earlier one) and returns it for sending. Returns null when
  // the resend limits say to wait.
  async issue(userId: string): Promise<string | null> {
    if ((await this.waitSeconds(userId)) > 0) return null;
    const { now, ttlMs } = this.settings;
    const t = now();
    const code = OtpService.newCode();
    for (let attempt = 0; attempt < 5; attempt++) {
      const current = await this.store.getWithVersion<OtpRecord>(otpKey(userId));
      const windowOpen = current && t - current.value.sendsWindowStart < 3_600_000;
      const next: OtpRecord = {
        codeHash: this.hash(userId, code),
        expiresAt: t + ttlMs,
        attempts: 0,
        sentAt: t,
        sends: windowOpen ? current.value.sends + 1 : 1,
        sendsWindowStart: windowOpen ? current.value.sendsWindowStart : t,
      };
      if (await this.store.cas(otpKey(userId), current?.version ?? null, next)) return code;
    }
    return null;
  }

  async verify(userId: string, code: string): Promise<VerifyOutcome> {
    const { now, maxAttempts } = this.settings;
    const current = await this.store.getWithVersion<OtpRecord>(otpKey(userId));
    if (!current) return "expired";
    const rec = current.value;
    if (rec.expiresAt <= now()) return "expired";
    if (rec.attempts >= maxAttempts) return "locked";

    const given = Buffer.from(this.hash(userId, code));
    const expected = Buffer.from(rec.codeHash);
    const matches = given.length === expected.length && timingSafeEqual(given, expected);
    if (!matches) {
      // Counted with compare-and-set so parallel guesses cannot all slip in under the limit.
      await this.store.cas(otpKey(userId), current.version, { ...rec, attempts: rec.attempts + 1 });
      return rec.attempts + 1 >= maxAttempts ? "locked" : "wrong";
    }
    // Consumed with compare-and-set: of two simultaneous correct submissions only one succeeds.
    const consumed = await this.store.cas(otpKey(userId), current.version, { ...rec, expiresAt: 0 });
    return consumed ? "ok" : "expired";
  }

  async clear(userId: string): Promise<void> {
    await this.store.delete(otpKey(userId));
  }
}
