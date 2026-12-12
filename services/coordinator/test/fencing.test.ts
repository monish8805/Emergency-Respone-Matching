import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { NodeConfig } from "@emergency/shared";
import { createStorageApp } from "../../storage-node/src/app";
import { createCoordinatorApp } from "../src/app";
import { claimEpoch } from "../src/fencing";
import { NodeRegistry } from "../src/nodes";

// Two coordinators that both believe they are the leader (the situation Bully alone cannot rule
// out), against real storage servers. Fencing must let only the newer one change data.

interface Storage {
  config: NodeConfig;
  server: Server;
  data: Map<string, { value: unknown; version: number }>;
  epoch: () => number;
}

let storages: Storage[] = [];

async function startStorage(id: string, shard: number): Promise<Storage> {
  const { app, data, epoch } = createStorageApp(id, shard);
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return { config: { id, shard, url: `http://127.0.0.1:${port}` }, server, data, epoch };
}

beforeEach(async () => {
  storages = [];
  for (let shard = 0; shard < 3; shard++) {
    for (const n of ["a", "b", "c"]) storages.push(await startStorage(`s${shard}-${n}`, shard));
  }
});

afterEach(async () => {
  for (const s of storages) {
    s.server.closeAllConnections();
    await new Promise<void>((r) => s.server.close(() => r()));
  }
});

async function leaderWithEpoch(epoch: number) {
  const registry = new NodeRegistry(
    storages.map((s) => s.config),
    60_000,
  );
  let fencedBy: number | null = null;
  const app = createCoordinatorApp(registry, {
    epoch: () => (fencedBy === null ? epoch : undefined),
    isLeader: () => fencedBy === null,
    onStaleEpoch: (newer) => (fencedBy = newer),
  });
  for (const s of storages) await request(app).post("/internal/nodes/heartbeat").send({ id: s.config.id, bootId: "b" });
  const start = Date.now();
  while (!storages.every((s) => registry.statusOf(s.config.id) === "up")) {
    if (Date.now() - start > 5000) throw new Error("nodes did not come up");
    await new Promise((r) => setTimeout(r, 20));
  }
  return { app, fencedBy: () => fencedBy };
}

describe("epoch claims", () => {
  it("grants increasing epochs and never the same one twice", async () => {
    const nodes = storages.map((s) => s.config);
    const first = await claimEpoch(nodes, 1);
    const second = await claimEpoch(nodes, 1);
    expect(first).toBe(1);
    expect(second).toBe(2);
    // Two candidates racing for the same number: they end up with different epochs.
    const [x, y] = await Promise.all([claimEpoch(nodes, 3), claimEpoch(nodes, 3)]);
    expect(x).not.toBeNull();
    expect(y).not.toBeNull();
    expect(x).not.toBe(y);
  });

  it("fails without a majority of storage nodes", async () => {
    const nodes = storages.map((s) => s.config);
    const unreachable = nodes.slice(0, 5).map((n) => ({ ...n, url: "http://127.0.0.1:1" }));
    expect(await claimEpoch([...unreachable, ...nodes.slice(5)], 1, { timeoutMs: 300 })).toBeNull();
  });
});

describe("fencing an old leader", () => {
  it("refuses writes from the old leader once the new one has taken over", async () => {
    const old = await leaderWithEpoch(1);
    await request(old.app).put("/internal/data/request%3Afence").send({ v: "from old" }).expect(200);

    // A new leader is elected with a higher epoch and writes.
    expect(await claimEpoch(storages.map((s) => s.config), 2)).toBe(2);
    const fresh = await leaderWithEpoch(2);
    await request(fresh.app).put("/internal/data/request%3Afence").send({ v: "from new" }).expect(200);

    // The old leader still believes it leads: its write is refused and it learns it was replaced.
    await request(old.app).put("/internal/data/request%3Afence").send({ v: "stale" }).expect(503);
    expect(old.fencedBy()).toBe(2);
    // Having stepped down, it refuses further work like any follower.
    const res = await request(old.app).get("/internal/data/request%3Afence").expect(503);
    expect(res.headers["x-coordinator-role"]).toBe("follower");

    expect((await request(fresh.app).get("/internal/data/request%3Afence").expect(200)).body).toEqual({ v: "from new" });
  });

  it("a request keeps the epoch it was admitted under, even if the coordinator is re-elected meanwhile", async () => {
    // Storage is at epoch 2 (another leader). This coordinator admitted the request as leader of
    // epoch 1 and, while it ran, was re-elected with epoch 3. The request must still be refused:
    // it may have read under epoch 1, before the other leader's writes.
    expect(await claimEpoch(storages.map((s) => s.config), 2)).toBe(2);
    const registry = new NodeRegistry(
      storages.map((s) => s.config),
      60_000,
    );
    let phase: "setup" | "race" = "setup";
    let raceCalls = 0;
    const app = createCoordinatorApp(registry, {
      epoch: () => (phase === "setup" ? 2 : raceCalls++ === 0 ? 1 : 3),
    });
    for (const s of storages) await request(app).post("/internal/nodes/heartbeat").send({ id: s.config.id, bootId: "b" });
    const start = Date.now();
    while (!storages.every((s) => registry.statusOf(s.config.id) === "up")) {
      if (Date.now() - start > 5000) throw new Error("nodes did not come up");
      await new Promise((r) => setTimeout(r, 20));
    }

    phase = "race";
    await request(app).put("/internal/data/request%3Arace").send({ v: "from a stale request" }).expect(503);
    expect(storages.every((s) => !s.data.has("request:race"))).toBe(true);
    expect(storages.every((s) => s.epoch() === 2)).toBe(true);
  });
});
