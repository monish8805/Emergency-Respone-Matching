import request from "supertest";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@emergency/shared";
import { processMatch } from "../../matching-service/src/worker";
import { createRequestApp } from "../src/app";
import { bearer, testVerify } from "./helpers";

const requester = bearer("REQUESTER", "r1");
const provider = bearer("RESOURCE_PROVIDER", "p1");
const stranger = bearer("RESOURCE_PROVIDER", "p2");
const admin = bearer("ADMIN", "a1");

async function assigned() {
  const store = new MemoryStore();
  const app = createRequestApp({ store, verify: testVerify, publishMatch: async () => {} });
  const resource = (await request(app).post("/resources").set("authorization", provider).send({ type: "water", location: "12.9716, 77.5946" }).expect(201)).body;
  const created = (
    await request(app)
      .post("/requests")
      .set("authorization", requester)
      .send({ type: "water", location: "12.9716, 77.5946", details: "flat 4, call me", severity: "HIGH" })
      .expect(201)
  ).body;
  await processMatch(created.id, store);
  return { app, store, resource, created };
}

describe("public feed", () => {
  it("shows every role the public fields only", async () => {
    const { app, created, resource } = await assigned();
    for (const who of [requester, stranger, admin]) {
      // Without a filter the feed lists only requests still waiting for a resource; this one is taken.
      expect((await request(app).get("/feed").set("authorization", who).expect(200)).body.items).toHaveLength(0);
      const res = await request(app).get("/feed?status=ASSIGNED").set("authorization", who).expect(200);
      expect(res.body.items).toHaveLength(1);
      expect(Object.keys(res.body.items[0]).sort()).toEqual(["area", "createdAt", "ref", "severity", "status", "type"]);
      expect(res.body.items[0]).toMatchObject({ area: "near 13.0, 77.6", severity: "HIGH", status: "ASSIGNED" });
      for (const secret of [created.id, resource.id, "flat 4", "r1", "12.9716"]) expect(res.text).not.toContain(secret);
    }
  });

  it("needs a signed-in user, filters and refuses unknown filters", async () => {
    const { app } = await assigned();
    await request(app).get("/feed").expect(401);
    expect((await request(app).get("/feed?type=food").set("authorization", admin).expect(200)).body.total).toBe(0);
    expect((await request(app).get("/feed?severity=HIGH&status=ASSIGNED").set("authorization", admin).expect(200)).body.total).toBe(1);
    // status=ALL lists every request, whatever its status.
    expect((await request(app).get("/feed?status=ALL").set("authorization", admin).expect(200)).body.total).toBe(1);
    await request(app).get("/feed?status=nope").set("authorization", admin).expect(400);
  });
});

describe("provider assignments", () => {
  it("lists only the caller's own", async () => {
    const { app, created } = await assigned();
    const mine = await request(app).get("/assignments/mine").set("authorization", provider).expect(200);
    expect(mine.body.items.map((r: { id: string }) => r.id)).toEqual([created.id]);
    expect((await request(app).get("/assignments/mine").set("authorization", stranger).expect(200)).body.items).toEqual([]);
    await request(app).get("/assignments/mine").set("authorization", requester).expect(403);
  });

  it("can be declined twice, and an answer for another assignment is refused", async () => {
    const { app, created, resource } = await assigned();
    const answer = (what: string, resourceId: string) =>
      request(app).post(`/assignments/${created.id}/${what}`).set("authorization", provider).send({ resourceId });
    await answer("accept", "water-somethingelse").expect(409);
    await answer("reject", resource.id).expect(200);
    await answer("reject", resource.id).expect(200);
    await request(app).post(`/assignments/${created.id}/reject`).set("authorization", stranger).send({ resourceId: resource.id }).expect(403);
  });
});

describe("statistics", () => {
  it("count everything for an administrator and only their own for everyone else", async () => {
    const { app } = await assigned();
    const stats = async (who: string) => (await request(app).get("/stats").set("authorization", who).expect(200)).body;
    for (const who of [admin, requester, provider]) {
      expect((await stats(who)).requests).toMatchObject({ total: 1, byStatus: { ASSIGNED: 1 } });
    }
    expect((await stats(provider)).resources).toMatchObject({ total: 1, units: { free: 0, total: 1 } });
    expect((await stats(requester)).resources.total).toBe(0);
    for (const who of [stranger, bearer("REQUESTER", "r2")]) {
      expect(await stats(who)).toMatchObject({ requests: { total: 0 }, resources: { total: 0 } });
    }
    await request(app).get("/stats").expect(401);
  });
});

describe("manual matching is gone", () => {
  // Resources are assigned only by the matcher; an administrator cannot pick one by hand.
  it("has no route to list candidates or assign a resource, for anyone", async () => {
    const store = new MemoryStore();
    const app = createRequestApp({ store, verify: testVerify, publishMatch: async () => {} });
    for (const who of [admin, requester, provider]) {
      await request(app).get("/matching").set("authorization", who).expect(404);
      await request(app).post("/matching/some-request").set("authorization", who).send({ resourceId: "water-x" }).expect(404);
    }
  });

  it("an administrator cannot make a request ASSIGNED by changing its status either", async () => {
    const store = new MemoryStore();
    const app = createRequestApp({ store, verify: testVerify, publishMatch: async () => {} });
    const made = (await request(app).post("/requests").set("authorization", requester).send({ type: "water", location: "Zone A" }).expect(201)).body;
    await request(app).put(`/requests/${made.id}/status`).set("authorization", admin).send({ status: "ASSIGNED" }).expect(409);
  });
});

describe("contact details", () => {
  it("are shown to both sides of a current assignment only", async () => {
    const { app, store, created } = await assigned();
    await store.put("user:r1", { id: "r1", name: "Rita", phone: "+911111111111", email: "rita@example.org", passwordHash: "secret" });
    await store.put("user:p1", { id: "p1", name: "Paul", phone: "+922222222222", email: "paul@example.org", passwordHash: "secret" });
    const forRequester = await request(app).get("/requests/mine").set("authorization", requester).expect(200);
    expect(forRequester.body.items[0].contact).toEqual({ name: "Paul", phone: "+922222222222", email: "paul@example.org" });
    const forProvider = await request(app).get("/assignments/mine").set("authorization", provider).expect(200);
    expect(forProvider.body.items[0].contact).toMatchObject({ name: "Rita", phone: "+911111111111" });
    expect(forProvider.text + forRequester.text).not.toContain("secret");
    await request(app).put(`/requests/${created.id}/status`).set("authorization", requester).send({ status: "CANCELLED" }).expect(200);
    const after = await request(app).get("/requests/mine").set("authorization", requester).expect(200);
    expect(after.body.items[0].contact).toBeUndefined();
  });
});
