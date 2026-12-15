import { describe, expect, it } from "vitest";
import request from "supertest";
import {
  MemoryStore,
  requestKey,
  resourceKey,
  type EmergencyRequest,
  type Resource,
} from "@emergency/shared";
import { createRequestApp } from "../src/app";
import { processMatch } from "../../matching-service/src/worker";
import { bearer, testVerify } from "./helpers";

// Access control, with explicit identities and no default actor:
//   alice, bob     REQUESTER
//   pat, quinn     RESOURCE_PROVIDER
//   root           ADMIN
const alice = bearer("REQUESTER", "alice");
const bob = bearer("REQUESTER", "bob");
const pat = bearer("RESOURCE_PROVIDER", "pat");
const quinn = bearer("RESOURCE_PROVIDER", "quinn");
const root = bearer("ADMIN", "root");

function setup() {
  const queued: string[] = [];
  const store = new MemoryStore();
  const app = createRequestApp({
    store,
    verify: testVerify,
    publishMatch: async (id) => void queued.push(id),
    checkRabbit: async () => true,
    coordinatorHealth: async () => ({ ok: true, nodes: [], shards: [] }),
  });
  return { app, store, queued };
}
type Ctx = ReturnType<typeof setup>;

const as = (ctx: Ctx, who: string) => ({
  get: (path: string) => request(ctx.app).get(path).set("authorization", who),
  post: (path: string) => request(ctx.app).post(path).set("authorization", who),
  put: (path: string) => request(ctx.app).put(path).set("authorization", who),
});

async function newRequest(ctx: Ctx, who = alice, location = "Zone A", extra: object = {}): Promise<EmergencyRequest> {
  return (await as(ctx, who).post("/requests").send({ type: "water", location, ...extra }).expect(201)).body;
}
async function newResource(ctx: Ctx, who = pat, location = "Zone A"): Promise<Resource> {
  return (await as(ctx, who).post("/resources").send({ type: "water", location }).expect(201)).body;
}
// A request that the matcher has provisionally assigned to pat's resource.
async function assigned(ctx: Ctx) {
  const resource = await newResource(ctx, pat);
  const req = await newRequest(ctx, alice);
  expect(await processMatch(req.id, ctx.store)).toBe("assigned");
  return { req, resource };
}

describe("authentication on every route", () => {
  it("answers 401 without a token, with a malformed header or with a bad token", async () => {
    const ctx = setup();
    for (const [method, path] of [
      ["get", "/requests"],
      ["get", "/requests/mine"],
      ["get", "/requests/abc"],
      ["post", "/requests"],
      ["put", "/requests/abc/status"],
      ["get", "/resources"],
      ["post", "/resources"],
      ["put", "/resources/water-abc/status"],
      ["post", "/match/abc"],
      ["post", "/assignments/abc/accept"],
      ["get", "/system"],
    ] as const) {
      const res = await request(ctx.app)[method](path).send({});
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(res.headers["www-authenticate"]).toContain("Bearer");
    }
    await request(ctx.app).get("/requests").set("authorization", "Basic abc").expect(401);
    await request(ctx.app).get("/requests").set("authorization", "Bearer").expect(401);
    await request(ctx.app).get("/requests").set("authorization", "Bearer garbage").expect(401);
  });

  it("keeps the liveness probe and the service banner public", async () => {
    const ctx = setup();
    await request(ctx.app).get("/health").expect(200);
    await request(ctx.app).get("/").expect(200);
  });
});

describe("administrative APIs", () => {
  it("are refused to requesters and providers, and open to admins", async () => {
    const ctx = setup();
    for (const who of [alice, pat]) {
      await as(ctx, who).get("/system").expect(403);
      await as(ctx, who).get("/requests").expect(403); // the full list of every request
    }
    await as(ctx, alice).get("/resources").expect(403);
    await as(ctx, root).get("/system").expect(200);
    await as(ctx, root).get("/requests").expect(200);
    await as(ctx, root).get("/resources").expect(200);
  });

  it("do not let an admin create requests or resources, which belong to requesters and providers", async () => {
    const ctx = setup();
    await as(ctx, root).post("/requests").send({ type: "water", location: "Zone A" }).expect(403);
    await as(ctx, root).post("/resources").send({ type: "water", location: "Zone A" }).expect(403);
  });
});

describe("requester ownership", () => {
  it("stores the owner and lists only the caller's requests under /requests/mine", async () => {
    const ctx = setup();
    const a = await newRequest(ctx, alice);
    await newRequest(ctx, bob);
    expect(a.ownerId).toBe("alice");
    const mine = await as(ctx, alice).get("/requests/mine").expect(200);
    expect(mine.body.items.map((r: EmergencyRequest) => r.id)).toEqual([a.id]);
    expect(mine.body.total).toBe(1);
  });

  it("does not let another requester read, cancel or match someone else's request", async () => {
    const ctx = setup();
    const a = await newRequest(ctx, alice);
    await as(ctx, bob).get(`/requests/${a.id}`).expect(403);
    await as(ctx, bob).put(`/requests/${a.id}/status`).send({ status: "CANCELLED" }).expect(403);
    await as(ctx, bob).post(`/match/${a.id}`).expect(403);
    expect((await ctx.store.get<EmergencyRequest>(requestKey(a.id)))!.status).toBe("PENDING");
  });

  it("lets the owner read and cancel, but not push the request through the provider's steps", async () => {
    const ctx = setup();
    const a = await newRequest(ctx, alice);
    await as(ctx, alice).get(`/requests/${a.id}`).expect(200);
    await as(ctx, alice).put(`/requests/${a.id}/status`).send({ status: "COMPLETED" }).expect(403);
    await as(ctx, alice).put(`/requests/${a.id}/status`).send({ status: "IN_PROGRESS" }).expect(403);
    await as(ctx, alice).post(`/match/${a.id}`).expect(200);
    const cancelled = await as(ctx, alice).put(`/requests/${a.id}/status`).send({ status: "CANCELLED" }).expect(200);
    expect(cancelled.body.status).toBe("CANCELLED");
    // The lifecycle still applies to an allowed caller: a cancelled request cannot be cancelled "again" into something else.
    await as(ctx, alice).put(`/requests/${a.id}/status`).send({ status: "CANCELLED" }).expect(200);
  });

  it("lets an admin read and change any request", async () => {
    const ctx = setup();
    const a = await newRequest(ctx, alice);
    await as(ctx, root).get(`/requests/${a.id}`).expect(200);
    await as(ctx, root).put(`/requests/${a.id}/status`).send({ status: "CANCELLED" }).expect(200);
  });

  it("treats a request without an owner (created before accounts) as admin-only", async () => {
    const ctx = setup();
    const legacy: EmergencyRequest = { id: "old-1", type: "water", location: "Zone A", details: "", status: "PENDING", resourceId: null, createdAt: new Date().toISOString() };
    await ctx.store.put(requestKey(legacy.id), legacy);
    await as(ctx, alice).get(`/requests/${legacy.id}`).expect(403);
    await as(ctx, alice).put(`/requests/${legacy.id}/status`).send({ status: "CANCELLED" }).expect(403);
    await as(ctx, root).put(`/requests/${legacy.id}/status`).send({ status: "CANCELLED" }).expect(200);
  });

  it("ignores an owner or provider id sent in the body", async () => {
    const ctx = setup();
    const a = await as(ctx, alice).post("/requests").send({ type: "water", location: "Zone A", ownerId: "bob" }).expect(201);
    expect(a.body.ownerId).toBe("alice");
    const r = await as(ctx, pat).post("/resources").send({ type: "water", location: "Zone A", providerId: "quinn" }).expect(201);
    expect(r.body.providerId).toBe("pat");
  });

  it("validates the new request fields", async () => {
    const ctx = setup();
    await as(ctx, alice).post("/requests").send({ type: "water", location: "Zone A", severity: "URGENT" }).expect(400);
    await as(ctx, alice).post("/requests").send({ type: "water", location: "Zone A", quantity: 0 }).expect(400);
    const ok = await newRequest(ctx, alice, "Zone A", { severity: "CRITICAL", quantity: 40, peopleAffected: 120 });
    expect(ok).toMatchObject({ severity: "CRITICAL", quantity: 40, peopleAffected: 120 });
    const defaults = await newRequest(ctx, alice, "Zone B");
    expect(defaults).toMatchObject({ severity: "MEDIUM", quantity: 1, peopleAffected: null });
  });
});

describe("provider ownership", () => {
  it("sets the provider and lists only the caller's own resources", async () => {
    const ctx = setup();
    const mine = await newResource(ctx, pat);
    await newResource(ctx, quinn);
    expect(mine).toMatchObject({ providerId: "pat", capacity: 1, available: 1 });
    const list = await as(ctx, pat).get("/resources").expect(200);
    expect(list.body.items.map((r: Resource) => r.id)).toEqual([mine.id]);
    expect((await as(ctx, root).get("/resources")).body.total).toBe(2);
  });

  it("lets only the owner change a resource: not another provider, a requester or even an admin", async () => {
    const ctx = setup();
    const r = await newResource(ctx, pat);
    await as(ctx, quinn).put(`/resources/${r.id}/status`).send({ status: "UNAVAILABLE" }).expect(403);
    await as(ctx, alice).put(`/resources/${r.id}/status`).send({ status: "UNAVAILABLE" }).expect(403);
    expect((await ctx.store.get<Resource>(resourceKey(r.id)))!.status).toBe("AVAILABLE");
    await as(ctx, pat).put(`/resources/${r.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);
    await as(ctx, root).put(`/resources/${r.id}/status`).send({ status: "AVAILABLE" }).expect(403);
    expect((await ctx.store.get<Resource>(resourceKey(r.id)))!.status).toBe("UNAVAILABLE");
  });

  it("does not let a provider mark a resource ASSIGNED by hand", async () => {
    const ctx = setup();
    const r = await newResource(ctx, pat);
    await as(ctx, pat).put(`/resources/${r.id}/status`).send({ status: "ASSIGNED" }).expect(400);
  });

  it("does not let a requester register resources or a provider create requests", async () => {
    const ctx = setup();
    await as(ctx, alice).post("/resources").send({ type: "water", location: "Zone A" }).expect(403);
    await as(ctx, pat).post("/requests").send({ type: "water", location: "Zone A" }).expect(403);
  });

  it("shows a request in full only to the provider whose resource is assigned to it", async () => {
    const ctx = setup();
    const { req } = await assigned(ctx);
    await as(ctx, pat).get(`/requests/${req.id}`).expect(200);
    await as(ctx, quinn).get(`/requests/${req.id}`).expect(403);
    await as(ctx, bob).get(`/requests/${req.id}`).expect(403);
  });

  it("does not show a pending request to any provider", async () => {
    const ctx = setup();
    const req = await newRequest(ctx, alice);
    await as(ctx, pat).get(`/requests/${req.id}`).expect(403);
  });
});

describe("accepting and declining assignments", () => {
  it("lets only the assigned provider answer", async () => {
    const ctx = setup();
    const { req } = await assigned(ctx);
    await as(ctx, quinn).post(`/assignments/${req.id}/accept`).expect(403);
    await as(ctx, alice).post(`/assignments/${req.id}/accept`).expect(403);
    await as(ctx, root).post(`/assignments/${req.id}/accept`).expect(403);
    await as(ctx, quinn).post(`/assignments/${req.id}/reject`).expect(403);
    expect((await ctx.store.get<EmergencyRequest>(requestKey(req.id)))!.status).toBe("ASSIGNED");
  });

  it("accepting keeps the request ASSIGNED; the administrator then runs the delivery, never the provider", async () => {
    const ctx = setup();
    const { req, resource } = await assigned(ctx);
    // before the provider has answered, nobody can start it
    await as(ctx, root).put(`/requests/${req.id}/status`).send({ status: "IN_PROGRESS" }).expect(409);

    const accepted = await as(ctx, pat).post(`/assignments/${req.id}/accept`).expect(200);
    expect(accepted.body.status).toBe("ASSIGNED");
    expect(accepted.body.acceptedAt).toBeTruthy();
    await as(ctx, pat).post(`/assignments/${req.id}/accept`).expect(200); // answering twice is harmless

    // the provider (owner or not) has no say over the stages; neither has the requester beyond cancelling
    for (const status of ["IN_PROGRESS", "COMPLETED", "CANCELLED"]) {
      await as(ctx, pat).put(`/requests/${req.id}/status`).send({ status }).expect(403);
    }
    await as(ctx, quinn).put(`/requests/${req.id}/status`).send({ status: "COMPLETED" }).expect(403);
    await as(ctx, alice).put(`/requests/${req.id}/status`).send({ status: "COMPLETED" }).expect(403);

    expect((await as(ctx, root).put(`/requests/${req.id}/status`).send({ status: "IN_PROGRESS" }).expect(200)).body.status).toBe("IN_PROGRESS");
    const done = await as(ctx, root).put(`/requests/${req.id}/status`).send({ status: "COMPLETED" }).expect(200);
    expect(done.body.status).toBe("COMPLETED");
    expect((await ctx.store.get<Resource>(resourceKey(resource.id)))!.status).toBe("AVAILABLE"); // given back
  });

  it("returns the request to the queue on decline and never offers that resource again", async () => {
    const ctx = setup();
    const { req, resource } = await assigned(ctx);
    ctx.queued.length = 0;

    const declined = await as(ctx, pat).post(`/assignments/${req.id}/reject`).expect(200);
    expect(declined.body).toMatchObject({ status: "PENDING", resourceId: null, declinedResourceIds: [resource.id] });
    expect(Date.parse(declined.body.declinedAt[resource.id])).toBeGreaterThan(Date.now() - 60_000);
    expect((await ctx.store.get<Resource>(resourceKey(resource.id)))!.status).toBe("AVAILABLE");
    expect(ctx.queued).toEqual([req.id]); // looked for another resource straight away

    // The only resource is the declined one: no match. A second resource is found instead.
    expect(await processMatch(req.id, ctx.store)).toBe("no-match");
    const other = await newResource(ctx, quinn);
    expect(await processMatch(req.id, ctx.store)).toBe("assigned");
    expect((await ctx.store.get<EmergencyRequest>(requestKey(req.id)))!.resourceId).toBe(other.id);
  });

  it("releases a declined resource that was left claimed by a crash", async () => {
    const ctx = setup();
    const { req, resource } = await assigned(ctx);
    // Crash between the two steps of a decline: the request is PENDING again but the resource is still claimed.
    await ctx.store.put(requestKey(req.id), {
      ...(await ctx.store.get<EmergencyRequest>(requestKey(req.id)))!,
      status: "PENDING",
      resourceId: null,
      declinedResourceIds: [resource.id],
    });
    expect(await processMatch(req.id, ctx.store)).toBe("no-match");
    expect((await ctx.store.get<Resource>(resourceKey(resource.id)))!.status).toBe("AVAILABLE");
  });

  it("is not possible once the request is no longer awaiting an answer", async () => {
    const ctx = setup();
    const { req } = await assigned(ctx);
    await as(ctx, pat).post(`/assignments/${req.id}/accept`).expect(200);
    await as(ctx, pat).post(`/assignments/${req.id}/reject`).expect(409);
  });
});

describe("idempotency keys belong to their owner", () => {
  it("gives two users who send the same key two different records", async () => {
    const ctx = setup();
    const body = { type: "water", location: "Zone A" };
    const a = await as(ctx, alice).post("/requests").set("Idempotency-Key", "shared-key-1").send(body).expect(201);
    const b = await as(ctx, bob).post("/requests").set("Idempotency-Key", "shared-key-1").send(body).expect(201);
    expect(a.body.id).not.toBe(b.body.id);
    // Bob cannot learn that Alice used the key, nor read her record through it.
    expect(b.body.ownerId).toBe("bob");
    const replay = await as(ctx, alice).post("/requests").set("Idempotency-Key", "shared-key-1").send(body).expect(200);
    expect(replay.body.id).toBe(a.body.id);
  });

  it("does the same for resources", async () => {
    const ctx = setup();
    const body = { type: "water", location: "Zone A" };
    const a = await as(ctx, pat).post("/resources").set("Idempotency-Key", "shared-key-2").send(body).expect(201);
    const b = await as(ctx, quinn).post("/resources").set("Idempotency-Key", "shared-key-2").send(body).expect(201);
    expect(a.body.id).not.toBe(b.body.id);
  });
});
