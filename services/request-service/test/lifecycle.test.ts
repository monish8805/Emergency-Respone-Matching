import { describe, expect, it } from "vitest";
import request from "supertest";
import {
  MemoryStore,
  REQUEST_STATUSES,
  canTransition,
  requestKey,
  resourceKey,
  type EmergencyRequest,
  type Resource,
} from "@emergency/shared";
import { bearer, createTestApp } from "./helpers";
import { processMatch } from "../../matching-service/src/worker";

function setup() {
  const queued: string[] = [];
  const store = new MemoryStore();
  const app = createTestApp({ store, publishMatch: async (id) => void queued.push(id) });
  return { app, store, queued };
}
type Ctx = ReturnType<typeof setup>;

async function newResource(ctx: Ctx, type = "water", location = "Zone A"): Promise<Resource> {
  return (await request(ctx.app).post("/resources").send({ type, location }).expect(201)).body;
}
async function newRequest(ctx: Ctx, type = "water", location = "Zone A"): Promise<EmergencyRequest> {
  return (await request(ctx.app).post("/requests").send({ type, location }).expect(201)).body;
}
// The provider (provider-1 owns every resource in these tests) accepts the match. The request stays ASSIGNED.
const accept = (ctx: Ctx, id: string) =>
  request(ctx.app).post(`/assignments/${id}/accept`).set("authorization", bearer("RESOURCE_PROVIDER", "provider-1")).expect(200);
const getRequest = (ctx: Ctx, id: string) => ctx.store.get<EmergencyRequest>(requestKey(id));
const getResource = (ctx: Ctx, id: string) => ctx.store.get<Resource>(resourceKey(id));

describe("request status rules", () => {
  // Every (from, to) pair: the API must agree with the rules in canTransition.
  const pairs = REQUEST_STATUSES.flatMap((from) => REQUEST_STATUSES.map((to) => [from, to] as const));

  it.each(pairs)("%s -> %s", async (from, to) => {
    const ctx = setup();
    const resource = await newResource(ctx);
    const req = await newRequest(ctx);
    // Put the request into the starting state the way the system would.
    const assigned = from !== "PENDING";
    // An assigned request here has been accepted by its provider; the admin may only run accepted deliveries.
    await ctx.store.put(requestKey(req.id), {
      ...req,
      status: from,
      resourceId: assigned ? resource.id : null,
      ...(assigned ? { acceptedAt: new Date().toISOString() } : {}),
    });
    if (assigned) {
      await ctx.store.put(resourceKey(resource.id), { ...resource, status: "ASSIGNED", availability: false, assignedRequestId: req.id });
    }

    const res = await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: to });

    if (canTransition(from, to)) {
      expect(res.status).toBe(200);
      expect((await getRequest(ctx, req.id))!.status).toBe(to);
    } else {
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/cannot change/i);
      expect(res.body.allowed).toEqual(expect.any(Array));
      expect((await getRequest(ctx, req.id))!.status).toBe(from); // unchanged
    }
  });

  it("cannot assign a pending request by hand, so no request is ever ASSIGNED without a resource", async () => {
    const ctx = setup();
    const req = await newRequest(ctx, "food", "Nowhere");
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "ASSIGNED" }).expect(409);
    const after = (await getRequest(ctx, req.id))!;
    expect(after.status).toBe("PENDING");
    expect(after.resourceId).toBeNull();
  });

  it("cannot reopen a completed request", async () => {
    const ctx = setup();
    const req = await newRequest(ctx);
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "CANCELLED" }).expect(200);
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "PENDING" }).expect(409);
    expect((await getRequest(ctx, req.id))!.status).toBe("CANCELLED");
  });

  it("a request goes through its whole life: matched, started, completed, resource freed", async () => {
    const ctx = setup();
    const res = await newResource(ctx);
    const req = await newRequest(ctx);
    expect(await processMatch(req.id, ctx.store)).toBe("assigned");
    await accept(ctx, req.id);
    expect((await getRequest(ctx, req.id))!.status).toBe("ASSIGNED"); // accepting does not start the delivery
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "IN_PROGRESS" }).expect(200);
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "COMPLETED" }).expect(200);
    expect(await getResource(ctx, res.id)).toMatchObject({ status: "AVAILABLE", availability: true, assignedRequestId: null });
  });

  it("the administrator cannot start or finish a delivery before the provider has accepted it", async () => {
    const ctx = setup();
    await newResource(ctx);
    const req = await newRequest(ctx);
    expect(await processMatch(req.id, ctx.store)).toBe("assigned");
    for (const status of ["IN_PROGRESS", "COMPLETED"]) {
      const res = await request(ctx.app).put(`/requests/${req.id}/status`).send({ status }).expect(409);
      expect(res.body.error).toMatch(/has not accepted/);
    }
    expect((await getRequest(ctx, req.id))!.status).toBe("ASSIGNED");
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "CANCELLED" }).expect(200); // cancelling is always possible
  });

  it("an invalid change loses cleanly against a concurrent valid one", async () => {
    const ctx = setup();
    const req = await newRequest(ctx);
    const results = await Promise.all([
      request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "CANCELLED" }),
      request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "ASSIGNED" }),
      request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "COMPLETED" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    expect((await getRequest(ctx, req.id))!.status).toBe("CANCELLED");
  });
});

describe("changing the status of an assigned resource", () => {
  async function assignedPair(ctx: Ctx) {
    const resource = await newResource(ctx);
    const req = await newRequest(ctx);
    expect(await processMatch(req.id, ctx.store)).toBe("assigned");
    return { resource, req };
  }

  it("never leaves two requests assigned to the same resource", async () => {
    const ctx = setup();
    const { resource, req: a } = await assignedPair(ctx);
    // The operator sets the resource back to AVAILABLE with the dropdown, then another request arrives.
    await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "AVAILABLE" }).expect(200);
    const b = await newRequest(ctx);
    await processMatch(b.id, ctx.store);

    const [A, B] = [(await getRequest(ctx, a.id))!, (await getRequest(ctx, b.id))!];
    const assignedToResource = [A, B].filter((r) => r.status === "ASSIGNED" && r.resourceId === resource.id);
    expect(assignedToResource.length).toBeLessThanOrEqual(1);
  });

  it("returns the request to PENDING when its resource becomes unavailable, and queues it again", async () => {
    const ctx = setup();
    const { resource, req } = await assignedPair(ctx);
    ctx.queued.length = 0;
    const res = await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);

    expect(res.body).toMatchObject({ status: "UNAVAILABLE", availability: false, assignedRequestId: null, releasedRequestId: req.id });
    expect(await getRequest(ctx, req.id)).toMatchObject({ status: "PENDING", resourceId: null });
    expect(ctx.queued).toEqual([req.id]); // it will look for another resource
    // and the unavailable resource cannot be taken by anyone
    const other = await newRequest(ctx);
    expect(await processMatch(other.id, ctx.store)).toBe("no-match");
  });

  it("rematches the request once a withdrawn resource is offered again", async () => {
    const ctx = setup();
    const { resource, req } = await assignedPair(ctx);
    await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);
    await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "AVAILABLE" }).expect(200);
    expect(await processMatch(req.id, ctx.store)).toBe("assigned");
    expect(await getResource(ctx, resource.id)).toMatchObject({ status: "ASSIGNED", assignedRequestId: req.id });
  });

  it("keeps held units when the resource is offered again", async () => {
    const ctx = setup();
    const { resource, req } = await assignedPair(ctx);
    await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "AVAILABLE" }).expect(200);
    expect(await getRequest(ctx, req.id)).toMatchObject({ status: "ASSIGNED", resourceId: resource.id });
    expect(await getResource(ctx, resource.id)).toMatchObject({ status: "ASSIGNED", available: 0 });
  });

  it("also returns an in-progress request to PENDING", async () => {
    const ctx = setup();
    const { resource, req } = await assignedPair(ctx);
    await accept(ctx, req.id);
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "IN_PROGRESS" }).expect(200);
    await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);
    // back in the queue, and the next match has to be accepted again
    const back = (await getRequest(ctx, req.id))!;
    expect(back).toMatchObject({ status: "PENDING", resourceId: null });
    expect(back.acceptedAt).toBeUndefined();
  });

  it("leaves finished requests alone", async () => {
    const ctx = setup();
    const { resource, req } = await assignedPair(ctx);
    await accept(ctx, req.id);
    await request(ctx.app).put(`/requests/${req.id}/status`).send({ status: "COMPLETED" }).expect(200);
    const res = await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);
    expect(res.body.releasedRequestId).toBeUndefined();
    expect((await getRequest(ctx, req.id))!.status).toBe("COMPLETED");
  });

  it("changes a resource that is not assigned without touching any request", async () => {
    const ctx = setup();
    const resource = await newResource(ctx);
    const res = await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);
    expect(res.body).toMatchObject({ status: "UNAVAILABLE", availability: false });
    expect(res.body.releasedRequestId).toBeUndefined();
  });

  it("refuses to set ASSIGNED by hand", async () => {
    const ctx = setup();
    const { resource, req } = await assignedPair(ctx);
    await request(ctx.app).put(`/resources/${resource.id}/status`).send({ status: "ASSIGNED" }).expect(400);
    expect(await getRequest(ctx, req.id)).toMatchObject({ status: "ASSIGNED", resourceId: resource.id });
  });
});
