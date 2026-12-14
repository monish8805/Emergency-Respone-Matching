import express from "express";
import type { NodeConfig } from "@emergency/shared";
import { createCoordinatorApp } from "./app";
import { BullyElector, electionRouter, httpTransport, type Peer } from "./bully";
import { claimEpoch } from "./fencing";
import { NodeRegistry } from "./nodes";

const port = Number(process.env.PORT ?? 3006);
const timeoutMs = Number(process.env.HEARTBEAT_TIMEOUT_MS ?? 6000);
const configs = JSON.parse(process.env.STORAGE_NODES ?? "[]") as NodeConfig[];

const registry = new NodeRegistry(configs, timeoutMs);

// COORDINATOR_PEERS lists every coordinator, lowest priority first:
//   [{"id":"coordinator-1","url":"http://coordinator-1:3006"}, ...]
// With it, the coordinators elect one leader with the Bully algorithm (bully.ts) and fence off old
// leaders with epochs (fencing.ts). Without it this process is the only coordinator and always leads.
const peers = JSON.parse(process.env.COORDINATOR_PEERS ?? "[]") as Peer[];
const selfId = process.env.COORDINATOR_ID ?? process.env.POD_NAME ?? "";

let elector: BullyElector | undefined;
if (peers.length > 0) {
  elector = new BullyElector({
    id: selfId,
    peers,
    transport: httpTransport,
    claimEpoch: (atLeast) => claimEpoch(configs, atLeast),
    heartbeatMs: Number(process.env.ELECTION_HEARTBEAT_MS ?? 1000),
    leaderTimeoutMs: Number(process.env.ELECTION_TIMEOUT_MS ?? 3500),
    // Heartbeats were handled by the previous leader, so start from "nobody is trusted yet" and let
    // every storage node be reconciled again, exactly like after a restart.
    onChange: (leader) => leader && registry.reset(),
  });
}

const app = createCoordinatorApp(registry, {
  // Set together with SHARD_PEERS on the storage nodes.
  shardElection: process.env.SHARD_ELECTION === "true",
  isLeader: () => (elector ? elector.isLeader() : true),
  epoch: () => elector?.currentEpoch(),
  onStaleEpoch: (newer) => elector?.stepDown(newer),
  describe: () => (elector ? { algorithm: "bully", ...elector.status() } : { algorithm: "none (single coordinator)" }),
});

// Coordinator-to-coordinator messages. Not under /internal, so followers answer them too.
if (elector) {
  const cluster = express.Router();
  cluster.use(express.json());
  cluster.use(electionRouter(elector));
  app.use("/cluster", cluster);
}

setInterval(() => {
  if (elector && !elector.isLeader()) return;
  for (const id of registry.checkTimeouts()) {
    console.log(`node ${id} marked down (no heartbeat)`);
  }
}, 2000);

const server = app.listen(port, () => {
  console.log(
    `coordinator ${selfId || ""} on :${port} with ${configs.length} storage nodes` +
      (elector ? ` (Bully election among ${peers.map((p) => p.id).join(", ")})` : ""),
  );
  elector?.start();
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    // Stop answering election messages so the others notice quickly and elect a new leader.
    elector?.stop();
    server.close();
    process.exit(0);
  });
}
