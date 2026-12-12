import request from "supertest";
import { describe, expect, it } from "vitest";
import { MemoryStore } from "@emergency/shared";
import { createRequestApp } from "../src/app";
import { clusterSnapshot } from "../src/cluster";
import { bearer, testVerify } from "./helpers";

describe("live system view", () => {
  const queues = async () => ({ waiting: 2, retry: 0, dead: 0, consumers: 1 });

  it("reports unreachable coordinators instead of failing", async () => {
    const snapshot = await clusterSnapshot(["http://127.0.0.1:1"], new MemoryStore(), queues);
    expect(snapshot.coordinators).toEqual([{ name: "127.0.0.1", reachable: false, leader: false, epoch: null }]);
    expect(snapshot).toMatchObject({ shards: [], queues: { waiting: 2 } });
  });

  it("is for administrators only", async () => {
    const app = createRequestApp({ store: new MemoryStore(), verify: testVerify, publishMatch: async () => {}, cluster: async () => ({ ok: 1 }) });
    await request(app).get("/cluster").set("authorization", bearer("ADMIN", "a")).expect(200, { ok: 1 });
    await request(app).get("/cluster").set("authorization", bearer("REQUESTER", "r")).expect(403);
  });
});
