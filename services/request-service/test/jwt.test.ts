import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { generateKeyPair } from "jose";
import {
  DEFAULT_TOKEN_SETTINGS,
  MemoryStore,
  createSessionCheck,
  createVerifier,
  sessionKey,
  signAccessToken,
  type SessionRecord,
} from "@emergency/shared";
import { createRequestApp } from "../src/app";

// The request service with the REAL token verifier (signature, expiry, issuer, audience, revoked session).
let keys: Awaited<ReturnType<typeof generateKeyPair>>;
beforeAll(async () => {
  keys = await generateKeyPair("EdDSA");
});

const principal = { sub: "alice", role: "REQUESTER" as const, sid: "s1" };

async function setup() {
  const store = new MemoryStore();
  const session: SessionRecord = {
    id: "s1",
    userId: "alice",
    refreshHash: "x",
    previousHash: null,
    rotatedAt: null,
    createdAt: Date.now(),
    expiresAt: Date.now() + 3600_000,
    absoluteExpiresAt: Date.now() + 3600_000,
    revoked: false,
  };
  await store.put(sessionKey("alice", "s1"), session);
  const verify = createVerifier({ publicKey: keys.publicKey, isActive: createSessionCheck(store) });
  const app = createRequestApp({ store, verify, publishMatch: async () => {} });
  return { app, store, session };
}

describe("request service with real JWTs", () => {
  it("accepts a valid token", async () => {
    const { app } = await setup();
    const token = await signAccessToken(keys.privateKey, principal);
    await request(app).post("/requests").set("authorization", `Bearer ${token}`).send({ type: "water", location: "Zone A" }).expect(201);
  });

  it("rejects an expired token", async () => {
    const { app } = await setup();
    const token = await signAccessToken(keys.privateKey, principal, DEFAULT_TOKEN_SETTINGS, -60);
    const res = await request(app).get("/requests/mine").set("authorization", `Bearer ${token}`).expect(401);
    expect(res.body.code).toBe("token_expired");
  });

  it("rejects tokens from another key, issuer or audience", async () => {
    const { app } = await setup();
    const other = await generateKeyPair("EdDSA");
    for (const token of [
      await signAccessToken(other.privateKey, principal),
      await signAccessToken(keys.privateKey, principal, { issuer: "evil", audience: DEFAULT_TOKEN_SETTINGS.audience }),
      await signAccessToken(keys.privateKey, principal, { issuer: DEFAULT_TOKEN_SETTINGS.issuer, audience: "other-api" }),
    ]) {
      await request(app).get("/requests/mine").set("authorization", `Bearer ${token}`).expect(401);
    }
  });

  it("rejects a valid token whose session was revoked (logout, suspension)", async () => {
    const { app, store, session } = await setup();
    const token = await signAccessToken(keys.privateKey, principal);
    await request(app).get("/requests/mine").set("authorization", `Bearer ${token}`).expect(200);
    await store.put(sessionKey("alice", "s1"), { ...session, revoked: true });
    const res = await request(app).get("/requests/mine").set("authorization", `Bearer ${token}`).expect(401);
    expect(res.body.code).toBe("session_revoked");
  });

  it("rejects a token whose session never existed", async () => {
    const { app } = await setup();
    const token = await signAccessToken(keys.privateKey, { ...principal, sid: "ghost" });
    await request(app).get("/requests/mine").set("authorization", `Bearer ${token}`).expect(401);
  });
});
