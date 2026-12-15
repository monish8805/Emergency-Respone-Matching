import { describe, expect, it } from "vitest";
import request from "supertest";
import { MemoryStore, resourceKey, type EmergencyRequest, type Resource } from "@emergency/shared";
import { createRequestApp } from "../src/app";
import { processMatch } from "../../matching-service/src/worker";
import { bearer, testVerify } from "./helpers";

const alice = bearer("REQUESTER", "alice");
const pat = bearer("RESOURCE_PROVIDER", "pat");
const root = bearer("ADMIN", "root");

function setup() {
  const store = new MemoryStore();
  const app = createRequestApp({ store, verify: testVerify, publishMatch: async () => {}, checkRabbit: async () => true });
  const as = (who: string) => ({
    get: (p: string) => request(app).get(p).set("authorization", who),
    post: (p: string) => request(app).post(p).set("authorization", who),
    delete: (p: string) => request(app).delete(p).set("authorization", who),
  });
  return { app, store, as };
}

const slugs = (body: { items: Array<{ slug: string; active: boolean }> }, active?: boolean) =>
  body.items.filter((c) => active === undefined || c.active === active).map((c) => c.slug);

describe("categories", () => {
  it("starts with the five default categories, visible to every signed-in role", async () => {
    const { as } = setup();
    for (const who of [alice, pat, root]) {
      const res = await as(who).get("/categories").expect(200);
      expect(slugs(res.body).sort()).toEqual(["food", "medicine", "shelter", "transportation", "water"]);
    }
  });

  it("only an administrator may add or remove one", async () => {
    const { as } = setup();
    for (const who of [alice, pat]) {
      await as(who).post("/categories").send({ label: "Ambulance" }).expect(403);
      await as(who).delete("/categories/water").expect(403);
    }
    await request(setup().app).get("/categories").expect(401);
  });

  it("adds a category, which can then be used by a requester and a provider", async () => {
    const { as } = setup();
    const created = await as(root).post("/categories").send({ label: "Blood Bank", description: "Units of blood" }).expect(201);
    expect(created.body).toMatchObject({ slug: "blood_bank", label: "Blood Bank", active: true, description: "Units of blood" });
    await as(alice).post("/requests").send({ type: "blood_bank", location: "Zone A" }).expect(201);
    const resource = await as(pat).post("/resources").send({ type: "blood_bank", location: "Zone A" }).expect(201);
    expect(resource.body.id.startsWith("blood_bank-")).toBe(true);
  });

  it("refuses a duplicate, a name that gives no usable slug, and an unknown category", async () => {
    const { as } = setup();
    await as(root).post("/categories").send({ label: "water" }).expect(409);
    await as(root).post("/categories").send({ label: "!!!" }).expect(400);
    await as(root).post("/categories").send({ label: "a" }).expect(400);
    await as(alice).post("/requests").send({ type: "nope", location: "Zone A" }).expect(400);
  });

  it("removing a category hides the option but keeps every record and its history", async () => {
    const { as, store } = setup();
    await as(root).post("/categories").send({ label: "Ambulance" }).expect(201);
    const req = (await as(alice).post("/requests").send({ type: "ambulance", location: "Zone A" }).expect(201)).body as EmergencyRequest;
    const resource = (await as(pat).post("/resources").send({ type: "ambulance", location: "Zone A" }).expect(201)).body as Resource;

    const removed = await as(root).delete("/categories/ambulance").expect(200);
    expect(removed.body).toMatchObject({ slug: "ambulance", active: false });
    expect(removed.body.retiredAt).toBeTruthy();

    // not offered for anything new, to requesters and providers alike
    await as(alice).post("/requests").send({ type: "ambulance", location: "Zone B" }).expect(400);
    await as(pat).post("/resources").send({ type: "ambulance", location: "Zone B" }).expect(400);
    // still listed (with its flag) so history can show its name
    expect(slugs((await as(alice).get("/categories")).body, false)).toEqual(["ambulance"]);

    // history is intact everywhere
    expect((await as(alice).get("/requests/mine")).body.items.map((r: EmergencyRequest) => r.id)).toEqual([req.id]);
    expect((await as(root).get("/requests")).body.items[0]).toMatchObject({ id: req.id, type: "ambulance" });
    expect((await as(root).get("/feed?type=ambulance")).body.items).toHaveLength(1);
    expect((await as(root).get("/resources?type=ambulance")).body.items.map((r: Resource) => r.id)).toEqual([resource.id]);
    expect(await store.get(resourceKey(resource.id))).toBeTruthy();
    const stats = (await as(root).get("/stats")).body;
    expect(stats.requests.byType.ambulance).toBe(1);
    expect(stats.resources.byType.ambulance).toBe(1);

    // work already in progress carries on: the open request is still matched
    expect(await processMatch(req.id, store)).toBe("assigned");
  });

  it("a retry of a request created before the category was removed is still answered", async () => {
    const { as } = setup();
    await as(root).post("/categories").send({ label: "Ambulance" }).expect(201);
    const send = () =>
      as(alice).post("/requests").set("Idempotency-Key", "same-key-12345").send({ type: "ambulance", location: "Zone A" });
    const first = await send().expect(201);
    await as(root).delete("/categories/ambulance").expect(200);
    const retry = await send().expect(200);
    expect(retry.body.id).toBe(first.body.id);
  });

  it("restores a removed category by adding it again, and 404s for an unknown one", async () => {
    const { as } = setup();
    await as(root).delete("/categories/food").expect(200);
    await as(alice).post("/requests").send({ type: "food", location: "Zone A" }).expect(400);
    const restored = await as(root).post("/categories").send({ label: "Food" }).expect(200);
    expect(restored.body).toMatchObject({ slug: "food", active: true });
    await as(alice).post("/requests").send({ type: "food", location: "Zone A" }).expect(201);
    await as(root).delete("/categories/nothing").expect(404);
  });

  it("erases a deleted category for good only when nothing ever used it", async () => {
    const { as, store } = setup();
    await as(root).post("/categories").send({ label: "Ambulance" }).expect(201);
    await as(root).post("/categories").send({ label: "Blood Bank" }).expect(201);
    await as(alice).post("/requests").send({ type: "blood_bank", location: "Zone A" }).expect(201);

    // an active category must be deleted first
    await as(root).delete("/categories/ambulance?permanent=true").expect(409);
    await as(root).delete("/categories/ambulance").expect(200);
    // only the administrator
    await as(alice).delete("/categories/ambulance?permanent=true").expect(403);
    // unused: erased, and gone from every list
    await as(root).delete("/categories/ambulance?permanent=true").expect(200);
    expect(slugs((await as(root).get("/categories")).body)).not.toContain("ambulance");
    expect(await store.get("category:ambulance")).toBeUndefined();
    await as(root).delete("/categories/ambulance?permanent=true").expect(404);

    // used: kept, its history needs the name
    await as(root).delete("/categories/blood_bank").expect(200);
    const kept = await as(root).delete("/categories/blood_bank?permanent=true").expect(409);
    expect(kept.body.error).toMatch(/history/);
    expect(slugs((await as(root).get("/categories")).body, false)).toEqual(["blood_bank"]);
  });

  it("a built-in category that was erased does not come back when the service restarts", async () => {
    const { as, store } = setup();
    await as(root).delete("/categories/shelter").expect(200);
    await as(root).delete("/categories/shelter?permanent=true").expect(200);
    const again = createRequestApp({ store, verify: testVerify, publishMatch: async () => {} });
    const res = await request(again).get("/categories").set("authorization", alice).expect(200);
    expect(slugs(res.body)).not.toContain("shelter");
  });

  it("removing a default category does not bring it back when the service restarts", async () => {
    const { as, store } = setup();
    await as(root).delete("/categories/shelter").expect(200);
    const again = createRequestApp({ store, verify: testVerify, publishMatch: async () => {} });
    const res = await request(again).get("/categories").set("authorization", alice).expect(200);
    expect(slugs(res.body, true)).not.toContain("shelter");
    expect(slugs(res.body, false)).toEqual(["shelter"]);
  });
});
