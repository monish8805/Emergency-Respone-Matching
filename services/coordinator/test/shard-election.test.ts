import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { shardFor, type NodeConfig } from "@emergency/shared";
import { createStorageApp } from "../../storage-node/src/app";
import { createCoordinatorApp } from "../src/app";
import { NodeRegistry } from "../src/nodes";

// Primary election inside each shard, with real storage servers over HTTP (3 shards of 3 nodes)
// and short election timings. The node listed last in a shard ("c") has the highest priority.

const TIMING = { heartbeatMs: 50, leaderTimeoutMs: 600, victoryWaitMs: 700, forwardTimeoutMs: 500, log: () => {} };

interface Storage {
  config: NodeConfig;
  server: Server;
  node: ReturnType<typeof createStorageApp>;
  member: ReturnType<ReturnType<typeof createStorageApp>["joinShard"]>;
  alive: boolean;
}

let storages: Storage[] = [];
let coordinator: ReturnType<typeof createCoordinatorApp>;
let registry: NodeRegistry;
let beats: ReturnType<typeof setInterval>;

async function listen(id: string, shard: number, port = 0) {
  const node = createStorageApp(id, shard);
  const server = await new Promise<Server>((resolve) => {
    const s = node.app.listen(port, () => resolve(s));
  });
  const config = { id, shard, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  return { node, server, config };
}

const peersOf = (configs: NodeConfig[], shard: number) =>
  configs.filter((c) => c.shard === shard).map(({ id, url }) => ({ id, url }));

const nodeOf = (id: string) => storages.find((s) => s.config.id === id)!;

async function stop(s: Storage) {
  s.alive = false;
  s.member.stop();
  s.server.closeAllConnections();
  await new Promise<void>((resolve) => s.server.close(() => resolve()));
}

// Starts a stopped node again on the same port, with no data.
async function restart(s: Storage) {
  const port = Number(new URL(s.config.url).port);
  const { node, server, config } = await listen(s.config.id, s.config.shard, port);
  const peers = peersOf(storages.map((x) => x.config), s.config.shard);
  const back = { config, server, node, member: node.joinShard(peers, TIMING), alive: true };
  storages[storages.indexOf(s)] = back;
  return back;
}

const heartbeat = (s: Storage) =>
  request(coordinator)
    .post("/internal/nodes/heartbeat")
    .send({ id: s.config.id, bootId: "boot", primary: s.member.isPrimary(), term: s.node.term() });

async function waitUntil(what: string, fn: () => Promise<boolean> | boolean, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const primaryIs = (shard: number, id: string) => () => registry.primaryOf(shard) === id && nodeOf(id).member.isPrimary();
const put = (key: string, value: object) => request(coordinator).put(`/internal/data/${encodeURIComponent(key)}`).send(value);
const get = (key: string) => request(coordinator).get(`/internal/data/${encodeURIComponent(key)}`);
const keyIn = (shard: number, label = "k") => {
  for (let i = 0; ; i++) if (shardFor(`request:${label}-${i}`, 3) === shard) return `request:${label}-${i}`;
};

beforeEach(async () => {
  storages = [];
  const started = [];
  for (let shard = 0; shard < 3; shard++) {
    for (const n of ["a", "b", "c"]) started.push(await listen(`s${shard}-${n}`, shard));
  }
  const configs = started.map((s) => s.config);
  storages = started.map((s) => ({ ...s, member: s.node.joinShard(peersOf(configs, s.config.shard), TIMING), alive: true }));
  registry = new NodeRegistry(configs, 60_000);
  coordinator = createCoordinatorApp(registry, { shardElection: true });
  beats = setInterval(() => {
    for (const s of storages) if (s.alive) void heartbeat(s).then(() => {}, () => {});
  }, 50);
  await waitUntil("every shard has a primary", () =>
    [0, 1, 2].every((shard) => primaryIs(shard, `s${shard}-c`)()) && configs.every((c) => registry.statusOf(c.id) === "up"),
  );
});

afterEach(async () => {
  clearInterval(beats);
  await Promise.all(storages.filter((s) => s.alive).map(stop));
});

describe("primary election in a shard", () => {
  it("elects exactly one primary per shard and reports it on /health", async () => {
    for (let shard = 0; shard < 3; shard++) {
      const primaries = storages.filter((s) => s.config.shard === shard && s.member.isPrimary());
      expect(primaries.map((s) => s.config.id)).toEqual([`s${shard}-c`]);
    }
    const health = await request(coordinator).get("/health").expect(200);
    expect(health.body.shards.map((s: { primary: string }) => s.primary)).toEqual(["s0-c", "s1-c", "s2-c"]);
  });

  it("replicates a write from the primary to both secondaries", async () => {
    const key = keyIn(0);
    const res = await put(key, { v: 1 }).expect(200);
    expect(res.body.replicasWritten).toBe(3);
    for (const id of ["s0-a", "s0-b", "s0-c"]) expect(nodeOf(id).node.data.get(key)?.value, id).toEqual({ v: 1 });
    expect((await get(key).expect(200)).body).toEqual({ v: 1 });
  });

  it("refuses a write sent straight to a secondary and names the primary", async () => {
    const res = await request(nodeOf("s0-a").node.app)
      .put("/internal/replicate/request%3Ax")
      .set("x-version", "1")
      .send({ v: 1 })
      .expect(421);
    expect(res.body.primary).toBe("s0-c");
  });

  it("elects the next node when the primary dies and keeps accepting writes", async () => {
    const key = keyIn(1);
    await put(key, { v: "before" }).expect(200);
    const oldTerm = nodeOf("s1-c").node.term();
    await stop(nodeOf("s1-c"));

    await waitUntil("s1-b takes over", primaryIs(1, "s1-b"));
    expect(nodeOf("s1-b").node.term()).toBeGreaterThan(oldTerm);
    const res = await put(key, { v: "after" }).expect(200);
    expect(res.body.replicasWritten).toBe(2);
    expect((await get(key).expect(200)).body).toEqual({ v: "after" });
  });

  it("a returning primary copies what it missed before taking writes again", async () => {
    const key = keyIn(2);
    await stop(nodeOf("s2-c"));
    await waitUntil("s2-b takes over", primaryIs(2, "s2-b"));
    await put(key, { v: "missed" }).expect(200);

    const back = await restart(nodeOf("s2-c"));
    await waitUntil("s2-c is primary again", primaryIs(2, "s2-c"));
    expect(back.node.data.get(key)?.value).toEqual({ v: "missed" });
    await put(key, { v: "next" }).expect(200);
    expect((await get(key).expect(200)).body).toEqual({ v: "next" });
  });

  it("refuses writes forwarded with an old term", async () => {
    const secondary = nodeOf("s0-a");
    await request(secondary.node.app)
      .put("/internal/data/request%3Aold")
      .set("x-version", "5")
      .set("x-term", String(secondary.node.term() - 1))
      .send({ v: 1 })
      .expect(409);
    expect(secondary.node.data.has("request:old")).toBe(false);
  });

  it("stops forwarding to a secondary the coordinator knows is down", async () => {
    const key = keyIn(2, "down");
    clearInterval(beats);
    await new Promise((r) => setTimeout(r, 200)); // let heartbeats already sent arrive
    registry.markDown("s2-a");
    const res = await put(key, { v: 1 }).expect(200);
    expect(res.body.replicasWritten).toBe(2);
    expect(nodeOf("s2-a").node.data.has(key)).toBe(false);
  });

  it("answers 503 when a shard has lost two of its three nodes", async () => {
    const key = keyIn(0);
    await put(key, { v: 1 }).expect(200);
    await stop(nodeOf("s0-a"));
    await stop(nodeOf("s0-b"));
    await put(key, { v: 2 }).expect(503);
  });

  it("still lets exactly one of many concurrent claims win", async () => {
    const key = keyIn(1, "cas");
    const url = `/internal/cas/${encodeURIComponent(key)}`;
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => request(coordinator).post(url).send({ expectedVersion: null, value: { by: i } })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(9);
  });
});
