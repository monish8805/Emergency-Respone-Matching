import express from "express";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  AuthError,
  InvalidCursorError,
  MAX_PAGE_SIZE,
  SELF_SERVICE_ROLES,
  StoreUnavailableError,
  UpdateConflictError,
  USER_PREFIX,
  USER_STATUSES,
  assertCan,
  authErrorHandler,
  authenticate,
  emailIndexKey,
  httpErrorMessage,
  paginate,
  principalOf,
  publicUser,
  sessionKey,
  sessionPrefix,
  updateRecord,
  userKey,
  type KeyValueStore,
  type Principal,
  type Role,
  type SessionRecord,
  type TokenVerifier,
  type UserRecord,
  logRequests,
  idFromIdempotencyKey,
} from "@emergency/shared";
import { dummyHash, hashPassword, verifyPassword } from "./passwords";
import { IpLimiter, LoginThrottle } from "./throttle";
import { DEFAULT_OTP_SETTINGS, OtpService } from "./otp";
import { MailerError, type Mailer } from "./mailer";
import { phoneSchema } from "./phone";

export interface AuthConfig {
  accessTtlSeconds: number;
  refreshTtlMs: number;
  // A session can never be refreshed past this age.
  sessionMaxAgeMs: number;
  maxFailures: number;
  lockMs: number;
  failureWindowMs: number;
  // Two refreshes with the same token this close together are a race, not theft.
  rotationGraceMs: number;
  ipLimit: { max: number; windowMs: number };
  otp: typeof DEFAULT_OTP_SETTINGS;
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  accessTtlSeconds: 10 * 60,
  refreshTtlMs: 7 * 24 * 3600_000,
  sessionMaxAgeMs: 30 * 24 * 3600_000,
  maxFailures: 3,
  lockMs: 60_000,
  failureWindowMs: 60_000,
  rotationGraceMs: 10_000,
  ipLimit: { max: 60, windowMs: 60_000 },
  otp: DEFAULT_OTP_SETTINGS,
};

export interface AuthDeps {
  store: KeyValueStore;
  // Mints an access token for a verified principal (the private key lives only in this service).
  issueAccessToken: (principal: Principal, ttlSeconds: number) => Promise<string>;
  // Verifies access tokens, for the endpoints that need a signed-in caller.
  verify: TokenVerifier;
  // Sends the one-time codes (sign-up confirmation and password reset).
  mailer: Mailer;
  // Secret that keys the stored code hashes (OTP_SECRET).
  otpSecret: string;
  config?: Partial<AuthConfig>;
  now?: () => number;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const emailSchema = z.string().trim().toLowerCase().email().max(254);
// Length matters more than composition rules; the upper bound keeps hashing cost bounded.
const passwordSchema = z.string().min(10, "at least 10 characters").max(128, "at most 128 characters");

const registerSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().trim().min(1).max(80),
  role: z.enum(SELF_SERVICE_ROLES),
  phone: phoneSchema,
});
const loginSchema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });
// The bootstrap administrator's password comes from the operator's environment and may be shorter
// than what people signing up are allowed.
const adminBootstrapPasswordSchema = z.string().min(6, "at least 6 characters").max(128, "at most 128 characters");
const verifySchema = z.object({ email: emailSchema, code: z.string().regex(/^\d{6}$/, "the code is 6 digits") });
const resendSchema = z.object({ email: emailSchema });
const resetSchema = verifySchema.extend({ password: passwordSchema });
// Keeps reset codes apart from sign-up codes: one can never be used as the other.
const resetSubject = (userId: string) => `reset:${userId}`;
const adminCreateSchema = z.object({
  email: emailSchema,
  password: passwordSchema,
  name: z.string().trim().min(1).max(80),
  role: z.enum(["ADMIN", "REQUESTER", "RESOURCE_PROVIDER"]),
  phone: phoneSchema,
});
const refreshSchema = z.object({ refreshToken: z.string().min(10).max(500) });
const statusSchema = z.object({ status: z.enum(USER_STATUSES) });

export function createAuthApp({ store, issueAccessToken, verify, mailer, otpSecret, config: overrides, now = Date.now }: AuthDeps) {
  const config: AuthConfig = { ...DEFAULT_AUTH_CONFIG, ...overrides };
  const otp = new OtpService(store, { ...config.otp, secret: otpSecret, now });
  const throttle = new LoginThrottle(store, {
    maxFailures: config.maxFailures,
    lockMs: config.lockMs,
    windowMs: config.failureWindowMs,
    now,
  });
  const ipLimiter = new IpLimiter(config.ipLimit.max, config.ipLimit.windowMs, now);

  const app = express();
  // Behind the web server the socket address is always the web server. TRUST_PROXY (number of
  // proxies in front) makes req.ip the real client for the per-address limit.
  const trust = process.env.TRUST_PROXY;
  if (trust !== undefined) app.set("trust proxy", /^\d+$/.test(trust) ? Number(trust) : trust);
  app.disable("x-powered-by");
  app.use(logRequests("auth"));
  app.use(express.json({ limit: "10kb" }));

  const invalid = (res: express.Response, error: z.ZodError) =>
    res.status(400).json({ error: "invalid request", details: error.flatten() });

  // Applied to every endpoint that takes credentials or tokens.
  const limitByIp: express.RequestHandler = (req, res, next) => {
    const ip = req.ip ?? "unknown";
    if (ipLimiter.take(ip)) return next();
    res.set("retry-after", String(ipLimiter.retryAfterSeconds(ip))).status(429).json({ error: "too many requests, slow down" });
  };

  // ---------- sessions ----------

  const refreshToken = (userId: string, sessionId: string, secret: string) => `${userId}.${sessionId}.${secret}`;

  function parseRefreshToken(token: string): { userId: string; sessionId: string; secret: string } | null {
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((p) => !p)) return null;
    return { userId: parts[0], sessionId: parts[1], secret: parts[2] };
  }

  async function startSession(user: UserRecord) {
    const secret = randomBytes(32).toString("base64url");
    const t = now();
    const session: SessionRecord = {
      id: randomUUID(),
      userId: user.id,
      refreshHash: sha256(secret),
      previousHash: null,
      rotatedAt: null,
      createdAt: t,
      expiresAt: t + config.refreshTtlMs,
      absoluteExpiresAt: t + config.sessionMaxAgeMs,
      revoked: false,
    };
    if (!(await store.cas(sessionKey(user.id, session.id), null, session))) throw new UpdateConflictError();
    return tokensFor(user, session, secret);
  }

  async function tokensFor(user: UserRecord, session: SessionRecord, secret: string) {
    const accessToken = await issueAccessToken({ sub: user.id, role: user.role, sid: session.id }, config.accessTtlSeconds);
    return {
      accessToken,
      expiresIn: config.accessTtlSeconds,
      refreshToken: refreshToken(user.id, session.id, secret),
      refreshExpiresAt: new Date(session.expiresAt).toISOString(),
      user: publicUser(user),
    };
  }

  async function revokeSession(userId: string, sessionId: string, reason: string) {
    await updateRecord<SessionRecord>(store, sessionKey(userId, sessionId), (s) =>
      s.revoked ? s : { ...s, revoked: true, revokedReason: reason },
    );
  }

  async function revokeAllSessions(userId: string, reason: string) {
    const sessions = await store.list<SessionRecord>(sessionPrefix(userId));
    await Promise.all(sessions.filter((s) => !s.value.revoked).map((s) => revokeSession(userId, s.value.id, reason)));
  }

  // ---------- public endpoints ----------

  app.get("/", (_req, res) => res.json({ service: "auth-service", health: "/health" }));
  app.get("/health", (_req, res) => res.json({ ok: true }));

  // Mails a fresh code to the user. Returns false when the email could not be sent (the account is
  // still created; they can ask for another code).
  async function sendCode(user: UserRecord): Promise<{ sent: boolean; waitSeconds: number }> {
    const code = await otp.issue(user.id);
    if (code === null) return { sent: false, waitSeconds: await otp.waitSeconds(user.id) };
    try {
      await mailer.sendOtp({
        to: { email: user.email, name: user.name },
        code,
        validMinutes: Math.round(config.otp.ttlMs / 60_000),
      });
      // So "was it sent?" is answerable from the log. No address and no code in the line.
      console.log(`verification email for user ${user.id} was accepted by the mail provider`);
      return { sent: true, waitSeconds: Math.ceil(config.otp.resendCooldownMs / 1000) };
    } catch (err) {
      // Never tell the caller why (it could name the provider's account state); the log has it.
      console.error(`could not send the verification code to user ${user.id}: ${err instanceof MailerError ? err.message : String(err)}`);
      return { sent: false, waitSeconds: 0 };
    }
  }

  // Creating an account does not sign anyone in: the email address must be confirmed first.
  app.post("/auth/register", limitByIp, async (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { email, password, name, role, phone } = parsed.data;

    const user: UserRecord = {
      id: randomUUID(),
      email,
      name,
      role,
      status: "UNVERIFIED",
      passwordHash: await hashPassword(password),
      createdAt: new Date(now()).toISOString(),
      phone,
    };
    // The user is written first and the email index second. The index write is the one that decides
    // who owns the address: if it loses, the user record is deleted again. A crash in between leaves
    // an unreachable user (no index entry points at it), which is harmless.
    await store.cas(userKey(user.id), null, user);
    if (!(await store.cas(emailIndexKey(email), null, { userId: user.id }))) {
      await store.delete(userKey(user.id));
      return res.status(409).json({ error: "an account with this email already exists" });
    }
    const sent = await sendCode(user);
    res.status(201).json({
      user: publicUser(user),
      verification: {
        required: true,
        channel: "email",
        codeSent: sent.sent,
        expiresInSeconds: Math.round(config.otp.ttlMs / 1000),
        resendAfterSeconds: sent.waitSeconds,
      },
    });
  });

  // Confirms the email with the code and signs the user in.
  app.post("/auth/verify", limitByIp, async (req, res) => {
    const parsed = verifySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { email, code } = parsed.data;
    const bad = (error: string, status = 400) => res.status(status).json({ error, code: "invalid_code" });

    const index = await store.get<{ userId: string }>(emailIndexKey(email));
    const user = index ? await store.get<UserRecord>(userKey(index.userId)) : undefined;
    // An unknown email, an already verified one and a wrong code all look the same from outside.
    if (!user || user.status !== "UNVERIFIED") return bad("invalid or expired code");

    const outcome = await otp.verify(user.id, code);
    if (outcome === "locked") return bad("too many wrong codes, request a new one", 429);
    if (outcome !== "ok") return bad(outcome === "expired" ? "invalid or expired code" : "incorrect code");

    const activated = await updateRecord<UserRecord>(store, userKey(user.id), (u) =>
      u.status === "UNVERIFIED" ? { ...u, status: "ACTIVE", emailVerifiedAt: new Date(now()).toISOString() } : u,
    );
    await otp.clear(user.id);
    res.json(await startSession(activated ?? user));
  });

  // Sends a new code. Always answers the same way, so it cannot be used to find out which emails are
  // registered; the limits (20 s apart, 5 an hour) are enforced silently.
  app.post("/auth/resend", limitByIp, async (req, res) => {
    const parsed = resendSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const index = await store.get<{ userId: string }>(emailIndexKey(parsed.data.email));
    const user = index ? await store.get<UserRecord>(userKey(index.userId)) : undefined;
    if (user && user.status === "UNVERIFIED") await sendCode(user);
    res.json({ ok: true, resendAfterSeconds: Math.ceil(config.otp.resendCooldownMs / 1000) });
  });

  // Emails a password reset code. Always answers the same way, and does not wait for the mail
  // provider, so neither the answer nor its timing says which emails are registered.
  app.post("/auth/forgot", limitByIp, async (req, res) => {
    const parsed = resendSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const index = await store.get<{ userId: string }>(emailIndexKey(parsed.data.email));
    const user = index ? await store.get<UserRecord>(userKey(index.userId)) : undefined;
    const code = user && user.status !== "SUSPENDED" ? await otp.issue(resetSubject(user.id)) : null;
    if (user && code !== null) {
      void mailer
        .sendOtp({
          to: { email: user.email, name: user.name },
          code,
          validMinutes: Math.round(config.otp.ttlMs / 60_000),
          purpose: "reset",
        })
        .catch((err: unknown) => {
          console.error(`could not send the reset code to user ${user.id}: ${err instanceof MailerError ? err.message : String(err)}`);
        });
    }
    res.json({ ok: true, resendAfterSeconds: Math.ceil(config.otp.resendCooldownMs / 1000) });
  });

  // Sets a new password with the emailed code, and signs every existing session out.
  app.post("/auth/reset", limitByIp, async (req, res) => {
    const parsed = resetSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { email, code, password } = parsed.data;
    // One answer for every failure, so it does not reveal whether the account exists.
    const bad = () => res.status(400).json({ error: "incorrect or expired code, check it or request a new one", code: "invalid_code" });

    const index = await store.get<{ userId: string }>(emailIndexKey(email));
    const user = index ? await store.get<UserRecord>(userKey(index.userId)) : undefined;
    if (!user || user.status === "SUSPENDED") return bad();
    if ((await otp.verify(resetSubject(user.id), code)) !== "ok") return bad();

    const passwordHash = await hashPassword(password);
    // Receiving the code also proves the address, so an unverified account becomes active.
    await updateRecord<UserRecord>(store, userKey(user.id), (u) =>
      u.status === "UNVERIFIED"
        ? { ...u, passwordHash, status: "ACTIVE", emailVerifiedAt: new Date(now()).toISOString() }
        : { ...u, passwordHash },
    );
    await revokeAllSessions(user.id, "password reset");
    await throttle.clear(email);
    await otp.clear(resetSubject(user.id));
    await otp.clear(user.id);
    res.json({ ok: true });
  });

  app.post("/auth/login", limitByIp, async (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { email, password } = parsed.data;

    const wait = await throttle.lockedFor(email);
    if (wait > 0) {
      return res
        .set("retry-after", String(Math.ceil(wait / 1000)))
        .status(429)
        .json({ error: "too many failed attempts, try again later" });
    }

    const index = await store.get<{ userId: string }>(emailIndexKey(email));
    const user = index ? await store.get<UserRecord>(userKey(index.userId)) : undefined;
    // Always do one password verification, so a missing account costs the same as a wrong password.
    const correct = await verifyPassword(user?.passwordHash ?? (await dummyHash()), password);
    if (!user || !correct) {
      res.locals.reason = user ? "wrong password" : "no account with that email";
      await throttle.recordFailure(email);
      return res.status(401).json({ error: "invalid email or password" });
    }
    if (user.status === "UNVERIFIED") {
      // Only said once the credentials were right, so it does not reveal which emails exist.
      return res.status(403).json({ error: "confirm your email address first: enter the code we sent you", code: "email_not_verified" });
    }
    if (user.status !== "ACTIVE") {
      return res.status(403).json({ error: "this account is suspended", code: "account_suspended" });
    }
    await throttle.clear(email);
    res.json(await startSession(user));
  });

  // Exchanges a refresh token for a new access token AND a new refresh token. The old refresh token
  // stops working. Presenting an old one again later means it leaked, so the whole session is revoked.
  app.post("/auth/refresh", limitByIp, async (req, res) => {
    const parsed = refreshSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const token = parseRefreshToken(parsed.data.refreshToken);
    const reject = () => res.status(401).json({ error: "invalid or expired refresh token", code: "invalid_refresh_token" });
    if (!token) return reject();

    const key = sessionKey(token.userId, token.sessionId);
    const current = await store.getWithVersion<SessionRecord>(key);
    if (!current) return reject();
    const session = current.value;
    const t = now();
    if (session.revoked || session.expiresAt <= t || session.absoluteExpiresAt <= t) return reject();

    const presented = sha256(token.secret);
    if (!sameHash(presented, session.refreshHash)) {
      if (session.previousHash && sameHash(presented, session.previousHash)) {
        if (session.rotatedAt !== null && t - session.rotatedAt <= config.rotationGraceMs) {
          // Another refresh with this same token just succeeded: this one lost the race.
          return res.status(409).json({ error: "this token was just refreshed, retry with the new one", code: "refresh_in_progress" });
        }
        await revokeSession(token.userId, token.sessionId, "refresh token reuse");
      }
      return reject();
    }

    const user = await store.get<UserRecord>(userKey(token.userId));
    if (!user || user.status !== "ACTIVE") return reject();

    const secret = randomBytes(32).toString("base64url");
    const rotated: SessionRecord = {
      ...session,
      refreshHash: sha256(secret),
      previousHash: session.refreshHash,
      rotatedAt: t,
      expiresAt: Math.min(t + config.refreshTtlMs, session.absoluteExpiresAt),
    };
    // Compare-and-set on the version we read: of two simultaneous refreshes exactly one rotates.
    if (!(await store.cas(key, current.version, rotated))) {
      return res.status(409).json({ error: "this token was just refreshed, retry with the new one", code: "refresh_in_progress" });
    }
    res.json(await tokensFor(user, rotated, secret));
  });

  // Ends the session the refresh token belongs to. Always 204, so it cannot be used to probe tokens.
  app.post("/auth/logout", limitByIp, async (req, res) => {
    const parsed = refreshSchema.safeParse(req.body);
    const token = parsed.success ? parseRefreshToken(parsed.data.refreshToken) : null;
    if (token) {
      const session = await store.get<SessionRecord>(sessionKey(token.userId, token.sessionId));
      const presented = sha256(token.secret);
      if (session && (sameHash(presented, session.refreshHash) || (session.previousHash && sameHash(presented, session.previousHash)))) {
        await revokeSession(token.userId, token.sessionId, "logout");
      }
    }
    res.status(204).end();
  });

  // ---------- signed-in endpoints ----------

  const signedIn = authenticate(verify);

  app.get("/auth/me", signedIn, async (_req, res) => {
    const principal = principalOf(res);
    const user = await store.get<UserRecord>(userKey(principal.sub));
    if (!user) throw new AuthError(401, "account no longer exists", "invalid_token");
    res.json({ user: publicUser(user) });
  });

  // ---------- administration ----------

  app.get("/admin/users", signedIn, async (req, res) => {
    assertCan(res, "admin:users");
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      return res.status(400).json({ error: `limit must be a whole number from 1 to ${MAX_PAGE_SIZE}` });
    }
    const role = typeof req.query.role === "string" ? (req.query.role as Role) : undefined;
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const cursor = typeof req.query.cursor === "string" && req.query.cursor ? req.query.cursor : undefined;
    // A sign-up that stopped half way leaves a record no email points to: it cannot be used, so it is not listed.
    const owners = new Set((await store.list<{ userId: string }>("useremail:")).map((e) => e.value.userId));
    const users = (await store.list<UserRecord>(USER_PREFIX))
      .map((e) => e.value)
      .filter((u) => owners.has(u.id))
      .filter((u) => (!role || u.role === role) && (!status || u.status === status))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const page = paginate(users, (u) => u.id, cursor, limit);
    res.json({ ...page, items: page.items.map(publicUser) });
  });

  app.get("/admin/users/:id", signedIn, async (req, res) => {
    assertCan(res, "admin:users");
    const user = await store.get<UserRecord>(userKey(String(req.params.id)));
    if (!user) return res.status(404).json({ error: "user not found" });
    res.json({ user: publicUser(user) });
  });

  // An administrator creates an already-verified account (no email code), for example for staff or
  // test accounts. The same unique-email rule applies.
  app.post("/admin/users", signedIn, async (req, res) => {
    assertCan(res, "admin:users");
    const parsed = adminCreateSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const { email, password, name, role, phone } = parsed.data;
    const t = new Date(now()).toISOString();
    const user: UserRecord = {
      id: randomUUID(),
      email,
      name,
      role,
      status: "ACTIVE",
      passwordHash: await hashPassword(password),
      createdAt: t,
      phone,
      emailVerifiedAt: t,
    };
    await store.cas(userKey(user.id), null, user);
    if (!(await store.cas(emailIndexKey(email), null, { userId: user.id }))) {
      await store.delete(userKey(user.id));
      return res.status(409).json({ error: "an account with this email already exists" });
    }
    res.status(201).json({ user: publicUser(user) });
  });

  // Suspending an account also ends all of its sessions, so it takes effect at once.
  app.put("/admin/users/:id/status", signedIn, async (req, res) => {
    const admin = assertCan(res, "admin:users");
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const id = String(req.params.id);
    if (id === admin.sub) return res.status(409).json({ error: "you cannot change your own account status" });
    const updated = await updateRecord<UserRecord>(store, userKey(id), (u) =>
      u.status === parsed.data.status ? u : { ...u, status: parsed.data.status },
    );
    if (!updated) return res.status(404).json({ error: "user not found" });
    if (updated.status === "SUSPENDED") await revokeAllSessions(id, "account suspended");
    res.json({ user: publicUser(updated) });
  });

  app.use(authErrorHandler());
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof StoreUnavailableError) {
      console.error(String(err));
      return res.status(503).json({ error: "storage unavailable" });
    }
    if (err instanceof UpdateConflictError) return res.status(409).json({ error: "too many concurrent changes, try again" });
    if (err instanceof InvalidCursorError) return res.status(400).json({ error: "invalid cursor" });
    const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: httpErrorMessage(status, "10 kb") });
  });

  return app;
}

// Creates the first administrator from the environment, once. Never overwrites an existing account
// (it only fills in the phone number of one that has none yet, so the sign-in form works for it).
export async function ensureAdmin(
  store: KeyValueStore,
  email: string,
  password: string,
  now = Date.now,
  phone?: string,
): Promise<"created" | "exists"> {
  const normalized = emailSchema.parse(email);
  adminBootstrapPasswordSchema.parse(password);
  const adminPhone = phone ? phoneSchema.parse(phone) : undefined;
  // Looked up first, so that a restart writes nothing when the account is there.
  const fillPhone = async () => {
    const index = await store.get<{ userId: string }>(emailIndexKey(normalized));
    if (index && adminPhone) await updateRecord<UserRecord>(store, userKey(index.userId), (u) => (u.phone ? u : { ...u, phone: adminPhone }));
    return index !== undefined;
  };
  if (await fillPhone()) return "exists";
  const t = new Date(now()).toISOString();
  const user: UserRecord = {
    // Derived from the email, so a retry after a half-finished attempt reuses the same record.
    id: idFromIdempotencyKey(normalized, "bootstrap-admin"),
    email: normalized,
    name: "Administrator",
    role: "ADMIN",
    status: "ACTIVE",
    passwordHash: await hashPassword(password),
    createdAt: t,
    emailVerifiedAt: t,
    ...(adminPhone ? { phone: adminPhone } : {}),
  };
  await store.cas(userKey(user.id), null, user);
  if (!(await store.cas(emailIndexKey(normalized), null, { userId: user.id }))) {
    await fillPhone();
    return "exists";
  }
  return "created";
}
