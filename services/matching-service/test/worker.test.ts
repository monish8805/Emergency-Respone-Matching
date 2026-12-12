import { describe, expect, it } from "vitest";
import {
  MemoryStore,
  requestKey,
  resourceKey,
  newResourceId,
  type EmergencyRequest,
  type RequestType,
  type Resource,
} from "@emergency/shared";
import { processMatch } from "../src/worker";
import { releaseStaleClaims, sweepPending } from "../src/sweeper";

let counter = 0;
async function addRequest(store: MemoryStore, type: RequestType, location: string, createdAt = new Date().toISOString()) {
  const r: EmergencyRequest = { id: `req-${++counter}`, type, location, details: "", status: "PENDING", resourceId: null, createdAt };
  await store.put(requestKey(r.id), r);
  return r;
}
async function addResource(store: MemoryStore, type: RequestType, location: string) {
  const r: Resource = { id: newResourceId(type, `res-${++counter}`), type, location, availability: true, status: "AVAILABLE", assignedRequestId: null };
  await store.put(resourceKey(r.id), r);
  return r;
}
const request = (store: MemoryStore, id: string) => store.get<EmergencyRequest>(requestKey(id));
const resource = (store: MemoryStore, id: string) => store.get<Resource>(resourceKey(id));

describe("processMatch", () => {
  it("assigns a matching resource and updates both records", async () => {
    const store = new MemoryStore();
    const res = await addResource(store, "water", "Zone A");
    const req = await addRequest(store, "water", "zone a ");
    expect(await processMatch(req.id, store)).toBe("assigned");
    expect(await request(store, req.id)).toMatchObject({ status: "ASSIGNED", resourceId: res.id });
    expect(await resource(store, res.id)).toMatchObject({ status: "ASSIGNED", availability: false, assignedRequestId: req.id });
  });

  it("only reads resources of the request's own type", async () => {
    const store = new MemoryStore();
    await addResource(store, "water", "Zone A");
    await addResource(store, "food", "Zone A");
    const req = await addRequest(store, "food", "Zone A");
    const prefixes: string[] = [];
    const list = store.list.bind(store);
    store.list = (async (prefix: string) => (prefixes.push(prefix), list(prefix))) as typeof store.list;
    expect(await processMatch(req.id, store)).toBe("assigned");
    expect(prefixes.filter((p) => p.startsWith("resource:"))).toEqual(["resource:food:"]);
  });

  it("leaves the request PENDING when nothing matches", async () => {
    const store = new MemoryStore();
    await addResource(store, "food", "Zone A");
    const req = await addRequest(store, "water", "Zone A");
    expect(await processMatch(req.id, store)).toBe("no-match");
    expect((await request(store, req.id))!.status).toBe("PENDING");
  });

  it("skips requests that are not pending, so redelivered jobs are harmless", async () => {
    const store = new MemoryStore();
    await addResource(store, "water", "A");
    const req = await addRequest(store, "water", "A");
    expect(await processMatch(req.id, store)).toBe("assigned");
    expect(await processMatch(req.id, store)).toBe("skipped");
    expect(await processMatch("does-not-exist", store)).toBe("skipped");
  });

  it("gives a single resource to only one of many simultaneous requests", async () => {
    const store = new MemoryStore();
    const res = await addResource(store, "water", "Zone A");
    const requests = await Promise.all(Array.from({ length: 10 }, () => addRequest(store, "water", "Zone A")));

    const outcomes = await Promise.all(requests.map((r) => processMatch(r.id, store)));

    expect(outcomes.filter((o) => o === "assigned")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "no-match")).toHaveLength(9);
    const assigned = (await Promise.all(requests.map((r) => request(store, r.id)))).filter((r) => r!.status === "ASSIGNED");
    expect(assigned).toHaveLength(1);
    expect((await resource(store, res.id))!.assignedRequestId).toBe(assigned[0]!.id);
  });

  it("gives every request its own resource when there are enough", async () => {
    const store = new MemoryStore();
    const resources = await Promise.all(Array.from({ length: 8 }, () => addResource(store, "food", "Zone B")));
    const requests = await Promise.all(Array.from({ length: 8 }, () => addRequest(store, "food", "Zone B")));

    const outcomes = await Promise.all(requests.map((r) => processMatch(r.id, store)));
    expect(outcomes.every((o) => o === "assigned")).toBe(true);

    const used = (await Promise.all(requests.map((r) => request(store, r.id)))).map((r) => r!.resourceId);
    expect(new Set(used).size).toBe(8);
    for (const r of resources) expect((await resource(store, r.id))!.status).toBe("ASSIGNED");
  });

  it("is safe when the same job is processed twice at once", async () => {
    const store = new MemoryStore();
    await addResource(store, "shelter", "A");
    await addResource(store, "shelter", "A");
    const req = await addRequest(store, "shelter", "A");
    const outcomes = await Promise.all([processMatch(req.id, store), processMatch(req.id, store), processMatch(req.id, store)]);
    expect(outcomes.filter((o) => o === "assigned")).toHaveLength(1);
    const claimed = (await store.list<Resource>("resource:")).filter((e) => e.value.status === "ASSIGNED");
    expect(claimed).toHaveLength(1); // no second resource got locked up by the duplicate job
  });

  it("completes an assignment that a crashed matcher left half-done", async () => {
    const store = new MemoryStore();
    const res = await addResource(store, "medicine", "A");
    const req = await addRequest(store, "medicine", "A");
    // Simulate: resource claimed for the request, but the process died before updating the request.
    await store.put(resourceKey(res.id), { ...res, status: "ASSIGNED", availability: false, assignedRequestId: req.id });
    const spare = await addResource(store, "medicine", "A");

    expect(await processMatch(req.id, store)).toBe("assigned");
    expect((await request(store, req.id))!.resourceId).toBe(res.id);
    expect((await resource(store, spare.id))!.status).toBe("AVAILABLE"); // spare not wasted
  });

  it("releases its claim if the request was cancelled while matching", async () => {
    const store = new MemoryStore();
    const res = await addResource(store, "water", "A");
    const req = await addRequest(store, "water", "A");
    // Cancel the request just after the matcher reads it but before it commits.
    const racing = new Proxy(store, {
      get(target, prop, receiver) {
        if (prop === "cas") {
          return async (key: string, v: number | null, value: unknown) => {
            if (key === requestKey(req.id)) {
              await target.put(key, { ...req, status: "CANCELLED" });
            }
            return target.cas(key, v, value);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(await processMatch(req.id, racing)).toBe("skipped");
    expect((await request(store, req.id))!.status).toBe("CANCELLED");
    expect(await resource(store, res.id)).toMatchObject({ status: "AVAILABLE", availability: true, assignedRequestId: null });
  });
});

describe("sweepPending", () => {
  const old = () => new Date(Date.now() - 60_000).toISOString();

  it("re-queues pending requests that a free resource could serve", async () => {
    const store = new MemoryStore();
    await addResource(store, "water", "Zone A");
    const waiting = await addRequest(store, "water", "Zone A", old());
    const queued: string[] = [];
    expect(await sweepPending(store, async (id) => void queued.push(id), 10_000)).toBe(1);
    expect(queued).toEqual([waiting.id]);
  });

  it("skips requests that are too new, already handled, or that no resource could serve", async () => {
    const store = new MemoryStore();
    await addResource(store, "water", "Zone A");
    await addRequest(store, "water", "Zone A", new Date().toISOString()); // too new
    const done = await addRequest(store, "water", "Zone A", old());
    await store.put(requestKey(done.id), { ...done, status: "ASSIGNED" }); // already handled
    await addRequest(store, "shelter", "Zone A", old()); // wrong type
    await addRequest(store, "water", "Zone Z", old()); // nobody there
    await addRequest(store, "water", "12.97, 77.59", old()); // zone resource never serves coordinates
    const queued: string[] = [];
    expect(await sweepPending(store, async (id) => void queued.push(id), 10_000)).toBe(0);
    expect(queued).toEqual([]);
  });

  it("does not keep re-queuing unmatchable requests on every sweep", async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 30; i++) await addRequest(store, "medicine", `Nowhere ${i}`, old());
    let published = 0;
    for (let sweep = 0; sweep < 5; sweep++) await sweepPending(store, async () => void published++, 0);
    expect(published).toBe(0);
  });

  it("queues a waiting request as soon as a matching resource appears", async () => {
    const store = new MemoryStore();
    const req = await addRequest(store, "food", "12.97, 77.59", old());
    const queued: string[] = [];
    expect(await sweepPending(store, async (id) => void queued.push(id), 0)).toBe(0);
    await addResource(store, "food", "12.975, 77.595"); // ~0.7 km away
    expect(await sweepPending(store, async (id) => void queued.push(id), 0)).toBe(1);
    expect(queued).toEqual([req.id]);
  });

  it("respects the matching radius", async () => {
    const store = new MemoryStore();
    await addRequest(store, "food", "12.97, 77.59", old());
    await addResource(store, "food", "12.99, 77.59"); // ~2.2 km away
    expect(await sweepPending(store, async () => {}, 0, { radiusKm: 1 })).toBe(0);
    expect(await sweepPending(store, async () => {}, 0, { radiusKm: 5 })).toBe(1);
  });

  it("re-queues a request whose resource claim was left half-finished by a crashed matcher", async () => {
    const store = new MemoryStore();
    const res = await addResource(store, "shelter", "Zone C");
    const req = await addRequest(store, "shelter", "Zone C", old());
    // The matcher claimed the resource but died before marking the request ASSIGNED.
    await store.put(resourceKey(res.id), { ...res, status: "ASSIGNED", availability: false, assignedRequestId: req.id });
    const queued: string[] = [];
    expect(await sweepPending(store, async (id) => void queued.push(id), 0)).toBe(1);
    expect(queued).toEqual([req.id]);
    expect(await processMatch(req.id, store)).toBe("assigned"); // and the next attempt completes it
  });

  it("propagates publish failures so the caller can log and retry on the next sweep", async () => {
    const store = new MemoryStore();
    await addResource(store, "water", "A");
    await addRequest(store, "water", "A", old());
    await expect(
      sweepPending(store, async () => {
        throw new Error("rabbit down");
      }, 0),
    ).rejects.toThrow("rabbit down");
  });
});

describe("distance-based matching", () => {
  it("assigns the nearest resource and records the distance", async () => {
    const store = new MemoryStore();
    await addResource(store, "water", "12.997, 77.59"); // ~3 km
    const near = await addResource(store, "water", "12.9745, 77.59"); // ~0.5 km
    const req = await addRequest(store, "water", "12.97, 77.59");
    expect(await processMatch(req.id, store)).toBe("assigned");
    const done = (await request(store, req.id))!;
    expect(done.resourceId).toBe(near.id);
    expect(done.distanceKm).toBeCloseTo(0.5, 1);
  });

  it("does not assign a resource outside the radius", async () => {
    const store = new MemoryStore();
    await addResource(store, "water", "13.5, 78.0");
    const req = await addRequest(store, "water", "12.97, 77.59");
    expect(await processMatch(req.id, store, { radiusKm: 5 })).toBe("no-match");
    expect((await request(store, req.id))!.status).toBe("PENDING");
    expect(await processMatch(req.id, store, { radiusKm: 100 })).toBe("assigned");
  });

  it("still matches zone names, with no distance", async () => {
    const store = new MemoryStore();
    const res = await addResource(store, "food", "Zone B");
    const req = await addRequest(store, "food", "zone b");
    expect(await processMatch(req.id, store)).toBe("assigned");
    const done = (await request(store, req.id))!;
    expect(done.resourceId).toBe(res.id);
    expect(done.distanceKm).toBeNull();
  });

  it("does not match a zone request with a coordinate resource", async () => {
    const store = new MemoryStore();
    await addResource(store, "food", "12.97, 77.59");
    const req = await addRequest(store, "food", "Zone B");
    expect(await processMatch(req.id, store)).toBe("no-match");
  });

  it("gives simultaneous nearby requests different resources, nearest first", async () => {
    const store = new MemoryStore();
    await Promise.all([
      addResource(store, "shelter", "12.9701, 77.59"),
      addResource(store, "shelter", "12.9702, 77.59"),
      addResource(store, "shelter", "12.9703, 77.59"),
    ]);
    const reqs = await Promise.all([1, 2, 3].map(() => addRequest(store, "shelter", "12.97, 77.59")));
    const outcomes = await Promise.all(reqs.map((r) => processMatch(r.id, store)));
    expect(outcomes.every((o) => o === "assigned")).toBe(true);
    const used = (await Promise.all(reqs.map((r) => request(store, r.id)))).map((r) => r!.resourceId);
    expect(new Set(used).size).toBe(3);
  });
});

describe("duplicate jobs and stale claims", () => {
  it("keeps the claim when another worker finished the same job with the same resource", async () => {
    const store = new MemoryStore();
    const res = await addResource(store, "water", "Zone A");
    const req = await addRequest(store, "water", "Zone A");
    const cas = store.cas.bind(store);
    let raced = false;
    // The second worker runs after the first has claimed the resource but before it updates the request.
    store.cas = async (key, version, value) => {
      if (!raced && key === requestKey(req.id)) {
        raced = true;
        expect(await processMatch(req.id, store)).toBe("assigned");
      }
      return cas(key, version, value);
    };
    expect(await processMatch(req.id, store)).toBe("skipped");
    expect(await request(store, req.id)).toMatchObject({ status: "ASSIGNED", resourceId: res.id });
    expect(await resource(store, res.id)).toMatchObject({ status: "ASSIGNED", assignedRequestId: req.id });
  });

  it("frees a resource left claimed by a finished request, and only that", async () => {
    const store = new MemoryStore();
    const done = await addResource(store, "water", "Zone A");
    const busy = await addResource(store, "water", "Zone B");
    const half = await addResource(store, "water", "Zone C");
    const [finished, active, waiting] = [
      await addRequest(store, "water", "Zone A"),
      await addRequest(store, "water", "Zone B"),
      await addRequest(store, "water", "Zone C"),
    ];
    await store.put(requestKey(finished.id), { ...finished, status: "COMPLETED", resourceId: done.id });
    await store.put(requestKey(active.id), { ...active, status: "IN_PROGRESS", resourceId: busy.id });
    for (const [r, owner] of [[done, finished], [busy, active], [half, waiting]] as const) {
      await store.put(resourceKey(r.id), { ...r, status: "ASSIGNED", availability: false, assignedRequestId: owner.id });
    }
    expect(await releaseStaleClaims(store)).toBe(1);
    expect(await resource(store, done.id)).toMatchObject({ status: "AVAILABLE", assignedRequestId: null });
    expect((await resource(store, busy.id))!.status).toBe("ASSIGNED");
    expect((await resource(store, half.id))!.status).toBe("ASSIGNED");
  });
});

describe("units and priority", () => {
  const put = (store: MemoryStore, r: EmergencyRequest) => store.put(requestKey(r.id), r);
  async function water(store: MemoryStore, capacity: number) {
    const res = await addResource(store, "water", "Zone A");
    await store.put(resourceKey(res.id), { ...res, capacity });
    return res.id;
  }
  async function need(store: MemoryStore, quantity: number, severity: EmergencyRequest["severity"] = "MEDIUM", minutesAgo = 0) {
    const r = await addRequest(store, "water", "Zone A", new Date(Date.now() - minutesAgo * 60_000).toISOString());
    await put(store, { ...r, quantity, severity });
    return r.id;
  }

  it("shares a resource until its units run out", async () => {
    const store = new MemoryStore();
    const id = await water(store, 10);
    const first = await need(store, 6);
    expect(await processMatch(first, store)).toBe("assigned");
    expect(await resource(store, id)).toMatchObject({ status: "AVAILABLE", available: 4 });
    expect(await processMatch(await need(store, 4), store)).toBe("assigned");
    expect(await resource(store, id)).toMatchObject({ status: "ASSIGNED", availability: false, available: 0 });
  });

  it("never hands out the same units twice", async () => {
    const store = new MemoryStore();
    const id = await water(store, 10);
    const ids = [await need(store, 4), await need(store, 4), await need(store, 4)];
    await Promise.all(ids.map((r) => processMatch(r, store)));
    expect((await resource(store, id))!.available).toBe(0);
    const all = (await store.list<EmergencyRequest>("request:")).map((e) => e.value);
    const total = (status: string) => all.filter((r) => r.status === status).reduce((sum, r) => sum + r.quantity!, 0);
    // Ten units given out, the two that did not fit still waiting.
    expect([total("ASSIGNED"), total("PENDING")]).toEqual([10, 2]);
  });

  it("serves the more severe request first, even when the job is for another one", async () => {
    const store = new MemoryStore();
    await water(store, 1);
    const low = await need(store, 1, "LOW", 5);
    const critical = await need(store, 1, "CRITICAL");
    expect(await processMatch(low, store)).toBe("no-match");
    expect((await request(store, critical))!.status).toBe("ASSIGNED");
  });

  it("lets a long wait outrank severity", async () => {
    const store = new MemoryStore();
    await water(store, 1);
    const old = await need(store, 1, "LOW", 240);
    await need(store, 1, "CRITICAL");
    expect(await processMatch(old, store)).toBe("assigned");
  });
});

describe("requests bigger than what is free", () => {
  const all = async (store: MemoryStore) => (await store.list<EmergencyRequest>("request:")).map((e) => e.value);
  async function setup(...capacities: number[]) {
    const store = new MemoryStore();
    for (const capacity of capacities) {
      const r = await addResource(store, "water", "Zone A");
      await store.put(resourceKey(r.id), { ...r, capacity });
    }
    const asked = await addRequest(store, "water", "Zone A");
    await store.put(requestKey(asked.id), { ...asked, quantity: 60 });
    return { store, id: asked.id };
  }

  it("takes what is free now and waits for the rest", async () => {
    const { store, id } = await setup(50);
    expect(await processMatch(id, store)).toBe("assigned");
    expect(await request(store, id)).toMatchObject({ status: "ASSIGNED", quantity: 50, requestedQuantity: 60 });
    const rest = (await all(store)).find((r) => r.splitFrom === id)!;
    expect(rest).toMatchObject({ status: "PENDING", quantity: 10, resourceId: null });
    // More water appears: the remainder gets it.
    const more = await addResource(store, "water", "Zone A");
    await store.put(resourceKey(more.id), { ...more, capacity: 30 });
    expect(await processMatch(rest.id, store)).toBe("assigned");
    expect(await resource(store, more.id)).toMatchObject({ available: 20 });
  });

  it("is covered by several resources at once when they are there", async () => {
    const { store, id } = await setup(50, 30);
    await processMatch(id, store);
    const parts = await all(store);
    expect(parts.map((r) => r.quantity).sort()).toEqual([10, 50]);
    expect(parts.every((r) => r.status === "ASSIGNED")).toBe(true);
  });

  it("prefers one resource that covers everything", async () => {
    const { store, id } = await setup(50, 80);
    await processMatch(id, store);
    expect(await all(store)).toHaveLength(1);
  });

  it("creates a remainder that was lost when the matcher stopped", async () => {
    const { store, id } = await setup(50);
    await processMatch(id, store);
    const rest = (await request(store, id))!.remainder!;
    await store.delete(requestKey(rest.id));
    await sweepPending(store, async () => {}, 0);
    expect(await request(store, rest.id)).toMatchObject({ status: "PENDING", quantity: 10 });
  });
});
