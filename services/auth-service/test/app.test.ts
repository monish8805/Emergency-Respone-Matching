import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { generateKeyPair, SignJWT } from "jose";
import {
  DEFAULT_TOKEN_SETTINGS,
  MemoryStore,
  createSessionCheck,
  createVerifier,
  emailIndexKey,
  sessionKey,
  signAccessToken,
  userKey,
  type SessionRecord,
  type UserRecord,
} from "@emergency/shared";
import { createAuthApp, ensureAdmin, type AuthConfig } from "../src/app";
import { BrevoMailer, MailerError, type Mailer, type OtpMessage } from "../src/mailer";

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => {
  keys = await generateKeyPair("EdDSA");
});

const PASSWORD = "correct horse battery";
const PHONE = "+919876543210";
const OTP_SECRET = "test-otp-secret-test-otp-secret-123";

// Collects the codes the service would have emailed, so tests can type them back in.
class CapturingMailer implements Mailer {
  sent: OtpMessage[] = [];
  failNext = false;
  async sendOtp(message: OtpMessage) {
    if (this.failNext) {
      this.failNext = false;
      throw new MailerError("brevo down");
    }
    this.sent.push(message);
  }
  lastCode(email: string) {
    return [...this.sent].reverse().find((m) => m.to.email === email)?.code;
  }
}

function setup(config: Partial<AuthConfig> = {}) {
  let clock = 1_800_000_000_000;
  const now = () => clock;
  const store = new MemoryStore();
  const mailer = new CapturingMailer();
  const verify = createVerifier({ publicKey: keys.publicKey, isActive: createSessionCheck(store, 0, now) });
  const app = createAuthApp({
    store,
    verify,
    mailer,
    otpSecret: OTP_SECRET,
    issueAccessToken: (p, ttl) => signAccessToken(keys.privateKey, p, DEFAULT_TOKEN_SETTINGS, ttl),
    config: { ipLimit: { max: 1000, windowMs: 60_000 }, ...config },
    now,
  });
  return { app, store, verify, mailer, advance: (ms: number) => (clock += ms) };
}
type Ctx = ReturnType<typeof setup>;

// phone: a number to send, or null to leave the field out (undefined would trigger the default).
const register = (ctx: Ctx, email: string, role = "REQUESTER", password = PASSWORD, phone: string | null = PHONE) =>
  request(ctx.app).post("/auth/register").send({ email, password, name: "Test User", role, phone: phone ?? undefined });
const login = (ctx: Ctx, email: string, password = PASSWORD, phone: string | null = PHONE) =>
  request(ctx.app).post("/auth/login").send({ email, password, phone: phone ?? undefined });
const verifyEmail = (ctx: Ctx, email: string, code: string) => request(ctx.app).post("/auth/verify").send({ email, code });
const refresh = (ctx: Ctx, refreshToken: string) => request(ctx.app).post("/auth/refresh").send({ refreshToken });

// Registers, types in the emailed code (which signs the user in), then signs in again with the password.
async function signedIn(ctx: Ctx, email: string, role = "REQUESTER") {
  await register(ctx, email, role).expect(201);
  await verifyEmail(ctx, email.toLowerCase(), ctx.mailer.lastCode(email.toLowerCase())!).expect(200);
  const res = await login(ctx, email).expect(200);
  return res.body as { accessToken: string; refreshToken: string; user: { id: string; role: string } };
}

async function adminSession(ctx: Ctx) {
  await ensureAdmin(ctx.store, "admin@example.org", "admin password 123", () => 1_800_000_000_000, "+15550100100");
  const res = await login(ctx, "admin@example.org", "admin password 123", "+1 (555) 010-0100").expect(200);
  return res.body as { accessToken: string; refreshToken: string };
}

describe("registration and login", () => {
  it("registers, confirms the email, then logs in and returns verifiable tokens", async () => {
    const ctx = setup();
    const created = await register(ctx, "Alice@Example.org").expect(201);
    expect(created.body.user).toMatchObject({ email: "alice@example.org", role: "REQUESTER", status: "UNVERIFIED", phone: PHONE });
    expect(created.body.verification).toMatchObject({ required: true, channel: "email", codeSent: true });
    expect(created.body.accessToken).toBeUndefined(); // creating an account does not sign anyone in
    expect(JSON.stringify(created.body)).not.toContain("passwordHash");
    await verifyEmail(ctx, "alice@example.org", ctx.mailer.lastCode("alice@example.org")!).expect(200);

    const res = await login(ctx, "alice@example.org").expect(200);
    const principal = await ctx.verify(res.body.accessToken);
    expect(principal).toMatchObject({ sub: created.body.user.id, role: "REQUESTER" });
    expect(res.body.refreshToken).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toContain("passwordHash");
  });

  it("stores a hash of the password, never the password", async () => {
    const ctx = setup();
    const { body } = await register(ctx, "bob@example.org").expect(201);
    const stored = (await ctx.store.get<UserRecord>(userKey(body.user.id)))!;
    expect(stored.passwordHash).toMatch(/^\$argon2id\$/);
    expect(JSON.stringify(stored)).not.toContain(PASSWORD);
  });

  it("refuses a duplicate email, whatever its case", async () => {
    const ctx = setup();
    await register(ctx, "dup@example.org").expect(201);
    await register(ctx, "DUP@example.org", "RESOURCE_PROVIDER").expect(409);
  });

  it("does not allow signing up as an administrator", async () => {
    const ctx = setup();
    await register(ctx, "evil@example.org", "ADMIN").expect(400);
  });

  it("validates input", async () => {
    const ctx = setup();
    await register(ctx, "not-an-email").expect(400);
    await register(ctx, "short@example.org", "REQUESTER", "short").expect(400);
    await register(ctx, "nophone@example.org", "REQUESTER", PASSWORD, null).expect(400);
    await register(ctx, "badphone@example.org", "REQUESTER", PASSWORD, "98765").expect(400); // no country code
    await register(ctx, "badphone2@example.org", "REQUESTER", PASSWORD, "+0123456789").expect(400);
    await request(ctx.app).post("/auth/register").send({}).expect(400);
  });

  it("rejects a wrong password and answers the same for an unknown email", async () => {
    const ctx = setup();
    await signedIn(ctx, "carol@example.org");
    const wrong = await login(ctx, "carol@example.org", "wrong password!!").expect(401);
    const unknown = await login(ctx, "nobody@example.org").expect(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  it("locks an account after repeated failures, even for the right password", async () => {
    const ctx = setup({ maxFailures: 3 });
    await signedIn(ctx, "dave@example.org");
    for (let i = 0; i < 3; i++) await login(ctx, "dave@example.org", "wrong password!!").expect(401);
    const locked = await login(ctx, "dave@example.org").expect(429);
    expect(Number(locked.headers["retry-after"])).toBeGreaterThan(0);

    ctx.advance(16 * 60_000); // the lock expires
    await login(ctx, "dave@example.org").expect(200);
  });

  it("also locks unknown emails, so lockout does not reveal which accounts exist", async () => {
    const ctx = setup({ maxFailures: 2 });
    await login(ctx, "ghost@example.org").expect(401);
    await login(ctx, "ghost@example.org").expect(401);
    await login(ctx, "ghost@example.org").expect(429);
  });

  it("limits requests per address", async () => {
    const ctx = setup({ ipLimit: { max: 3, windowMs: 60_000 } });
    for (let i = 0; i < 3; i++) await login(ctx, "x@example.org").expect(401);
    await login(ctx, "x@example.org").expect(429);
  });

  it("refuses a suspended account only after the password was right", async () => {
    const ctx = setup();
    const admin = await adminSession(ctx);
    const user = await signedIn(ctx, "frank@example.org");
    await request(ctx.app)
      .put(`/admin/users/${user.user.id}/status`)
      .set("authorization", `Bearer ${admin.accessToken}`)
      .send({ status: "SUSPENDED" })
      .expect(200);
    const res = await login(ctx, "frank@example.org").expect(403);
    expect(res.body.code).toBe("account_suspended");
    await login(ctx, "frank@example.org", "wrong password!!").expect(401);
  });
});

describe("access tokens", () => {
  it("rejects an expired token", async () => {
    const ctx = setup();
    const user = await signedIn(ctx, "erin@example.org");
    const principal = await ctx.verify(user.accessToken);
    const expired = await signAccessToken(keys.privateKey, principal, DEFAULT_TOKEN_SETTINGS, -60);
    await expect(ctx.verify(expired)).rejects.toMatchObject({ status: 401, code: "token_expired" });
    await request(ctx.app).get("/auth/me").set("authorization", `Bearer ${expired}`).expect(401);
  });

  it("rejects garbage, a token signed by another key, the wrong audience and the wrong issuer", async () => {
    const ctx = setup();
    const principal = { sub: "u1", role: "ADMIN" as const, sid: "s1" };
    const other = await generateKeyPair("EdDSA");
    await expect(ctx.verify("not.a.jwt")).rejects.toMatchObject({ status: 401 });
    await expect(ctx.verify(await signAccessToken(other.privateKey, principal))).rejects.toMatchObject({ status: 401 });
    await expect(
      ctx.verify(await signAccessToken(keys.privateKey, principal, { issuer: "emergency-auth", audience: "someone-else" })),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      ctx.verify(await signAccessToken(keys.privateKey, principal, { issuer: "evil", audience: "emergency-api" })),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("rejects a token whose role claim was tampered with", async () => {
    const ctx = setup();
    const user = await signedIn(ctx, "gina@example.org");
    const [header, , signature] = user.accessToken.split(".");
    const payload = JSON.parse(Buffer.from(user.accessToken.split(".")[1], "base64url").toString());
    payload.role = "ADMIN";
    const forged = `${header}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${signature}`;
    await expect(ctx.verify(forged)).rejects.toMatchObject({ status: 401 });
  });

  it("rejects an unsigned token and a token with an unknown role", async () => {
    const ctx = setup();
    const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"sub":"u","role":"ADMIN","sid":"s"}').toString("base64url")}.`;
    await expect(ctx.verify(unsigned)).rejects.toMatchObject({ status: 401 });
    const weird = await new SignJWT({ role: "SUPERUSER", sid: "s" })
      .setProtectedHeader({ alg: "EdDSA" })
      .setSubject("u")
      .setIssuer(DEFAULT_TOKEN_SETTINGS.issuer)
      .setAudience(DEFAULT_TOKEN_SETTINGS.audience)
      .setExpirationTime("5m")
      .sign(keys.privateKey);
    await expect(ctx.verify(weird)).rejects.toMatchObject({ status: 401 });
  });

  it("requires a token on protected endpoints", async () => {
    const ctx = setup();
    await request(ctx.app).get("/auth/me").expect(401);
    await request(ctx.app).get("/admin/users").expect(401);
  });
});

describe("refresh tokens", () => {
  it("rotates: the new refresh token works and the old one does not", async () => {
    const ctx = setup();
    const first = await signedIn(ctx, "hank@example.org");
    const second = (await refresh(ctx, first.refreshToken).expect(200)).body;
    expect(second.refreshToken).not.toBe(first.refreshToken);
    expect(second.accessToken).toBeTruthy();
    await refresh(ctx, second.refreshToken).expect(200);
  });

  it("stores only a hash of the refresh secret", async () => {
    const ctx = setup();
    const user = await signedIn(ctx, "iris@example.org");
    const [userId, sid, secret] = user.refreshToken.split(".");
    const session = (await ctx.store.get<SessionRecord>(sessionKey(userId, sid)))!;
    expect(JSON.stringify(session)).not.toContain(secret);
    expect(session.refreshHash).toHaveLength(64);
  });

  it("treats reuse of an old refresh token as theft and revokes the whole session", async () => {
    const ctx = setup();
    const first = await signedIn(ctx, "jack@example.org");
    const second = (await refresh(ctx, first.refreshToken).expect(200)).body;
    ctx.advance(60_000); // well past the race window
    await refresh(ctx, first.refreshToken).expect(401); // the leaked old token
    await refresh(ctx, second.refreshToken).expect(401); // so the current one is dead too
    await request(ctx.app).get("/auth/me").set("authorization", `Bearer ${second.accessToken}`).expect(401);
  });

  it("tells a racing refresh to retry instead of revoking the session", async () => {
    const ctx = setup();
    const first = await signedIn(ctx, "kate@example.org");
    const second = (await refresh(ctx, first.refreshToken).expect(200)).body;
    ctx.advance(2000);
    const raced = await refresh(ctx, first.refreshToken).expect(409);
    expect(raced.body.code).toBe("refresh_in_progress");
    await refresh(ctx, second.refreshToken).expect(200); // the session is still alive
  });

  it("cannot refresh after logout", async () => {
    const ctx = setup();
    const user = await signedIn(ctx, "leo@example.org");
    await request(ctx.app).post("/auth/logout").send({ refreshToken: user.refreshToken }).expect(204);
    await refresh(ctx, user.refreshToken).expect(401);
    // ... and the access token of that session stops working at once, too.
    await request(ctx.app).get("/auth/me").set("authorization", `Bearer ${user.accessToken}`).expect(401);
  });

  it("logout needs the real token and never reveals anything", async () => {
    const ctx = setup();
    const user = await signedIn(ctx, "mia@example.org");
    const [userId, sid] = user.refreshToken.split(".");
    await request(ctx.app).post("/auth/logout").send({ refreshToken: `${userId}.${sid}.wrongsecretwrongsecret` }).expect(204);
    await refresh(ctx, user.refreshToken).expect(200); // the forged logout did nothing
    await request(ctx.app).post("/auth/logout").send({ refreshToken: "garbage-garbage" }).expect(204);
  });

  it("rejects an expired refresh token, and one past the absolute session age", async () => {
    const ctx = setup({ refreshTtlMs: 60_000, sessionMaxAgeMs: 150_000 });
    const user = await signedIn(ctx, "ned@example.org");
    ctx.advance(61_000);
    await refresh(ctx, user.refreshToken).expect(401);

    const ctx2 = setup({ refreshTtlMs: 100_000, sessionMaxAgeMs: 150_000 });
    const user2 = await signedIn(ctx2, "ola@example.org");
    ctx2.advance(80_000);
    const again = (await refresh(ctx2, user2.refreshToken).expect(200)).body;
    ctx2.advance(80_000); // 160 s since login: beyond the absolute cap even though refreshed recently
    await refresh(ctx2, again.refreshToken).expect(401);
  });

  it("rejects malformed refresh tokens", async () => {
    const ctx = setup();
    await refresh(ctx, "aaaaaa.bbbbbbbbbb").expect(401); // two parts instead of three
    await refresh(ctx, "aaaaaaaaaaaa").expect(401);
    await refresh(ctx, "aaaa..cccccccccc").expect(401); // an empty part
    await refresh(ctx, "a.b").expect(400); // too short to be a token at all
    await request(ctx.app).post("/auth/refresh").send({}).expect(400);
  });

  it("does not refresh for an account suspended in the meantime", async () => {
    const ctx = setup();
    const admin = await adminSession(ctx);
    const user = await signedIn(ctx, "pam@example.org");
    await request(ctx.app)
      .put(`/admin/users/${user.user.id}/status`)
      .set("authorization", `Bearer ${admin.accessToken}`)
      .send({ status: "SUSPENDED" })
      .expect(200);
    await refresh(ctx, user.refreshToken).expect(401);
    await request(ctx.app).get("/auth/me").set("authorization", `Bearer ${user.accessToken}`).expect(401);
  });
});

describe("administration", () => {
  it("is for administrators only", async () => {
    const ctx = setup();
    const requester = await signedIn(ctx, "req@example.org", "REQUESTER");
    const provider = await signedIn(ctx, "prov@example.org", "RESOURCE_PROVIDER");
    for (const who of [requester, provider]) {
      await request(ctx.app).get("/admin/users").set("authorization", `Bearer ${who.accessToken}`).expect(403);
      await request(ctx.app)
        .put(`/admin/users/${requester.user.id}/status`)
        .set("authorization", `Bearer ${who.accessToken}`)
        .send({ status: "SUSPENDED" })
        .expect(403);
    }
  });

  it("lists users with filters and pagination, without password hashes", async () => {
    const ctx = setup();
    const admin = await adminSession(ctx);
    await signedIn(ctx, "a1@example.org", "REQUESTER");
    await signedIn(ctx, "a2@example.org", "REQUESTER");
    await signedIn(ctx, "p1@example.org", "RESOURCE_PROVIDER");
    const auth = { authorization: `Bearer ${admin.accessToken}` };

    const all = await request(ctx.app).get("/admin/users").set(auth).expect(200);
    expect(all.body.total).toBe(4);
    expect(JSON.stringify(all.body)).not.toContain("passwordHash");

    const providers = await request(ctx.app).get("/admin/users?role=RESOURCE_PROVIDER").set(auth).expect(200);
    expect(providers.body.items.map((u: { email: string }) => u.email)).toEqual(["p1@example.org"]);

    const first = await request(ctx.app).get("/admin/users?limit=3").set(auth).expect(200);
    expect(first.body.items).toHaveLength(3);
    const next = await request(ctx.app).get(`/admin/users?limit=3&cursor=${first.body.nextCursor}`).set(auth).expect(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.nextCursor).toBeNull();
  });

  it("suspends and reactivates an account, and cannot suspend itself", async () => {
    const ctx = setup();
    const admin = await adminSession(ctx);
    const adminId = (await ctx.verify(admin.accessToken)).sub;
    const user = await signedIn(ctx, "quin@example.org");
    const auth = { authorization: `Bearer ${admin.accessToken}` };

    await request(ctx.app).put(`/admin/users/${adminId}/status`).set(auth).send({ status: "SUSPENDED" }).expect(409);
    await request(ctx.app).put(`/admin/users/${user.user.id}/status`).set(auth).send({ status: "SUSPENDED" }).expect(200);
    await login(ctx, "quin@example.org").expect(403);
    await request(ctx.app).put(`/admin/users/${user.user.id}/status`).set(auth).send({ status: "ACTIVE" }).expect(200);
    await login(ctx, "quin@example.org").expect(200);
    await request(ctx.app).put("/admin/users/nope/status").set(auth).send({ status: "ACTIVE" }).expect(404);
  });
});

describe("email verification (one-time code)", () => {
  it("emails a six-digit code and activates the account once it is typed", async () => {
    const ctx = setup();
    await register(ctx, "vera@example.org").expect(201);
    expect(ctx.mailer.sent).toHaveLength(1);
    const code = ctx.mailer.lastCode("vera@example.org")!;
    expect(code).toMatch(/^\d{6}$/);
    expect(ctx.mailer.sent[0].to).toEqual({ email: "vera@example.org", name: "Test User" });

    const res = await verifyEmail(ctx, "vera@example.org", code).expect(200);
    expect(res.body.user.status).toBe("ACTIVE");
    expect(res.body.accessToken).toBeTruthy(); // verifying signs the user in
    expect(await ctx.verify(res.body.accessToken)).toMatchObject({ role: "REQUESTER" });
  });

  it("does not let an unverified account sign in, but says why once the credentials are right", async () => {
    const ctx = setup();
    await register(ctx, "wes@example.org").expect(201);
    const res = await login(ctx, "wes@example.org").expect(403);
    expect(res.body.code).toBe("email_not_verified");
    await login(ctx, "wes@example.org", "wrong password!!").expect(401); // wrong credentials reveal nothing
  });

  it("never stores the code, only a keyed hash of it", async () => {
    const ctx = setup();
    const { body } = await register(ctx, "xena@example.org").expect(201);
    const code = ctx.mailer.lastCode("xena@example.org")!;
    const stored = JSON.stringify(await ctx.store.get(`otp:${body.user.id}`));
    expect(stored).not.toContain(code);
    expect(stored).toMatch(/"codeHash":"[0-9a-f]{64}"/);
  });

  it("rejects a wrong code, and kills the code after five wrong tries", async () => {
    const ctx = setup();
    await register(ctx, "yuri@example.org").expect(201);
    const right = ctx.mailer.lastCode("yuri@example.org")!;
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) await verifyEmail(ctx, "yuri@example.org", wrong).expect(400);
    const locked = await verifyEmail(ctx, "yuri@example.org", wrong).expect(429);
    expect(locked.body.error).toMatch(/new one/);
    await verifyEmail(ctx, "yuri@example.org", right).expect(429); // even the right one is dead now
    // A fresh code (after the cooldown) works.
    ctx.advance(61_000);
    await request(ctx.app).post("/auth/resend").send({ email: "yuri@example.org" }).expect(200);
    await verifyEmail(ctx, "yuri@example.org", ctx.mailer.lastCode("yuri@example.org")!).expect(200);
  });

  it("rejects an expired code", async () => {
    const ctx = setup();
    await register(ctx, "zed@example.org").expect(201);
    ctx.advance(11 * 60_000);
    await verifyEmail(ctx, "zed@example.org", ctx.mailer.lastCode("zed@example.org")!).expect(400);
  });

  it("accepts a code only once", async () => {
    const ctx = setup();
    await register(ctx, "abe@example.org").expect(201);
    const code = ctx.mailer.lastCode("abe@example.org")!;
    await verifyEmail(ctx, "abe@example.org", code).expect(200);
    await verifyEmail(ctx, "abe@example.org", code).expect(400);
  });

  it("lets only one of two simultaneous correct submissions through", async () => {
    const ctx = setup();
    await register(ctx, "amy@example.org").expect(201);
    const code = ctx.mailer.lastCode("amy@example.org")!;
    const results = await Promise.all([verifyEmail(ctx, "amy@example.org", code), verifyEmail(ctx, "amy@example.org", code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
  });

  it("only accepts a six-digit code and answers the same for unknown emails", async () => {
    const ctx = setup();
    await verifyEmail(ctx, "nobody@example.org", "123456").expect(400);
    await verifyEmail(ctx, "nobody@example.org", "12345").expect(400);
    await verifyEmail(ctx, "nobody@example.org", "abcdef").expect(400);
  });

  it("limits resends: 20 seconds apart and five an hour, and never reveals which emails exist", async () => {
    const ctx = setup();
    await register(ctx, "bea@example.org").expect(201);
    const resend = (email: string) => request(ctx.app).post("/auth/resend").send({ email }).expect(200);
    await resend("bea@example.org");
    expect(ctx.mailer.sent).toHaveLength(1); // too soon: nothing sent, same answer
    ctx.advance(61_000);
    await resend("bea@example.org");
    expect(ctx.mailer.sent).toHaveLength(2);
    for (let i = 0; i < 6; i++) {
      ctx.advance(61_000);
      await resend("bea@example.org");
    }
    expect(ctx.mailer.sent).toHaveLength(5); // the hourly cap
    const unknown = await resend("ghost@example.org");
    const known = await resend("bea@example.org");
    expect(unknown.body).toEqual(known.body);
    expect(ctx.mailer.sent.some((m) => m.to.email === "ghost@example.org")).toBe(false);
  });

  it("keeps the account when the email cannot be sent, and lets the user ask again", async () => {
    const ctx = setup();
    ctx.mailer.failNext = true;
    const res = await register(ctx, "cal@example.org").expect(201);
    expect(res.body.verification.codeSent).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain("brevo"); // the provider's error stays in the log
    ctx.advance(61_000);
    await request(ctx.app).post("/auth/resend").send({ email: "cal@example.org" }).expect(200);
    await verifyEmail(ctx, "cal@example.org", ctx.mailer.lastCode("cal@example.org")!).expect(200);
  });

  it("does not resend to an account that is already verified", async () => {
    const ctx = setup();
    await signedIn(ctx, "dex@example.org");
    const before = ctx.mailer.sent.length;
    ctx.advance(61_000);
    await request(ctx.app).post("/auth/resend").send({ email: "dex@example.org" }).expect(200);
    expect(ctx.mailer.sent).toHaveLength(before);
  });
});

describe("forgotten password", () => {
  const NEW_PASSWORD = "a brand new password";
  const forgot = (ctx: Ctx, email: string) => request(ctx.app).post("/auth/forgot").send({ email }).expect(200);
  const reset = (ctx: Ctx, email: string, code: string, password = NEW_PASSWORD) =>
    request(ctx.app).post("/auth/reset").send({ email, code, password });

  it("sets a new password with the emailed code and ends existing sessions", async () => {
    const ctx = setup();
    const user = await signedIn(ctx, "ria@example.org");
    await forgot(ctx, "ria@example.org");
    expect(ctx.mailer.sent.at(-1)!.purpose).toBe("reset");
    const code = ctx.mailer.lastCode("ria@example.org")!;
    await reset(ctx, "ria@example.org", code).expect(200);
    await login(ctx, "ria@example.org").expect(401);
    await login(ctx, "ria@example.org", NEW_PASSWORD).expect(200);
    await refresh(ctx, user.refreshToken).expect(401);
    await reset(ctx, "ria@example.org", code).expect(400); // a code works once
  });

  it("answers the same for unknown emails and for wrong codes", async () => {
    const ctx = setup();
    await signedIn(ctx, "sam@example.org");
    const known = await forgot(ctx, "sam@example.org");
    const unknown = await forgot(ctx, "ghost@example.org");
    expect(known.body).toEqual(unknown.body);
    expect(ctx.mailer.sent.some((m) => m.to.email === "ghost@example.org")).toBe(false);
    const code = ctx.mailer.lastCode("sam@example.org")!;
    const wrong = code === "000000" ? "111111" : "000000";
    const a = await reset(ctx, "sam@example.org", wrong).expect(400);
    const b = await reset(ctx, "ghost@example.org", wrong).expect(400);
    expect(a.body).toEqual(b.body);
  });

  it("does not accept a sign-up code as a reset code, or the reverse", async () => {
    const ctx = setup();
    await register(ctx, "tia@example.org").expect(201);
    const signUpCode = ctx.mailer.lastCode("tia@example.org")!;
    await forgot(ctx, "tia@example.org");
    const resetCode = ctx.mailer.lastCode("tia@example.org")!;
    if (signUpCode !== resetCode) {
      await reset(ctx, "tia@example.org", signUpCode).expect(400);
      await verifyEmail(ctx, "tia@example.org", resetCode).expect(400);
    }
    await reset(ctx, "tia@example.org", resetCode).expect(200);
    await login(ctx, "tia@example.org", NEW_PASSWORD).expect(200); // the address is proven too
  });

  it("allows another code after 20 seconds, not before", async () => {
    const ctx = setup();
    await signedIn(ctx, "uma@example.org");
    const before = ctx.mailer.sent.length;
    await forgot(ctx, "uma@example.org");
    ctx.advance(19_000);
    await forgot(ctx, "uma@example.org");
    expect(ctx.mailer.sent).toHaveLength(before + 1);
    ctx.advance(2_000);
    await forgot(ctx, "uma@example.org");
    expect(ctx.mailer.sent).toHaveLength(before + 2);
  });
});

describe("phone number at sign-in", () => {
  it("is not asked for", async () => {
    const ctx = setup();
    await signedIn(ctx, "fay@example.org");
    await login(ctx, "fay@example.org", PASSWORD, null).expect(200);
  });
});

describe("accounts created by an administrator", () => {
  it("are verified at once and need no code", async () => {
    const ctx = setup();
    const admin = await adminSession(ctx);
    const res = await request(ctx.app)
      .post("/admin/users")
      .set("authorization", `Bearer ${admin.accessToken}`)
      .send({ email: "staff@example.org", password: PASSWORD, name: "Staff", role: "RESOURCE_PROVIDER", phone: PHONE })
      .expect(201);
    expect(res.body.user).toMatchObject({ status: "ACTIVE", role: "RESOURCE_PROVIDER" });
    expect(ctx.mailer.sent).toHaveLength(0);
    await login(ctx, "staff@example.org").expect(200);
  });

  it("are for administrators only and keep emails unique", async () => {
    const ctx = setup();
    const admin = await adminSession(ctx);
    const user = await signedIn(ctx, "plain@example.org");
    const body = { email: "other@example.org", password: PASSWORD, name: "X", role: "REQUESTER", phone: PHONE };
    await request(ctx.app).post("/admin/users").set("authorization", `Bearer ${user.accessToken}`).send(body).expect(403);
    await request(ctx.app).post("/admin/users").send(body).expect(401);
    await request(ctx.app).post("/admin/users").set("authorization", `Bearer ${admin.accessToken}`).send({ ...body, email: "plain@example.org" }).expect(409);
  });
});

describe("Brevo mailer", () => {
  const message: OtpMessage = { to: { email: "u@example.org", name: "U" }, code: "482913", validMinutes: 10 };

  it("calls the Brevo transactional email API as documented", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const mailer = new BrevoMailer({
      apiKey: "key-123",
      sender: { email: "noreply@example.org", name: "Emergency Response" },
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, init };
        return new Response('{"messageId":"<1@brevo>"}', { status: 201 });
      }) as unknown as typeof fetch,
    });
    await mailer.sendOtp(message);
    expect(seen!.url).toBe("https://api.brevo.com/v3/smtp/email");
    expect(seen!.init.method).toBe("POST");
    expect((seen!.init.headers as Record<string, string>)["api-key"]).toBe("key-123");
    const body = JSON.parse(String(seen!.init.body));
    expect(body.sender).toEqual({ email: "noreply@example.org", name: "Emergency Response" });
    expect(body.to).toEqual([{ email: "u@example.org", name: "U" }]);
    expect(body.textContent).toContain("482913");
    expect(body.htmlContent).toContain("482913");
  });

  it("turns a refusal or an outage into a MailerError that does not contain the key", async () => {
    const refused = new BrevoMailer({
      apiKey: "secret-key-xyz",
      sender: { email: "a@b.c", name: "n" },
      fetchImpl: (async () => new Response('{"message":"sender not verified"}', { status: 400 })) as unknown as typeof fetch,
    });
    await expect(refused.sendOtp(message)).rejects.toThrow(/400.*sender not verified/);
    const down = new BrevoMailer({
      apiKey: "secret-key-xyz",
      sender: { email: "a@b.c", name: "n" },
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    const err = await down.sendOtp(message).catch((e) => e);
    expect(err).toBeInstanceOf(MailerError);
    expect(String(err)).not.toContain("secret-key-xyz");
  });
});

describe("first administrator", () => {
  it("is created once and never overwritten", async () => {
    const store = new MemoryStore();
    expect(await ensureAdmin(store, "root@example.org", "first admin password")).toBe("created");
    expect(await ensureAdmin(store, "root@example.org", "a different password!")).toBe("exists");
    const index = (await store.get<{ userId: string }>(emailIndexKey("root@example.org")))!;
    const admin = (await store.get<UserRecord>(userKey(index.userId)))!;
    expect(admin.role).toBe("ADMIN");
    expect(await store.list("user:")).toHaveLength(1); // the losing attempt left nothing behind
  });

  it("rejects a weak password", async () => {
    await expect(ensureAdmin(new MemoryStore(), "root@example.org", "short")).rejects.toThrow();
  });
});
