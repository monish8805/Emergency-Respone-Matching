import express from "express";
import { performance } from "node:perf_hooks";
import { BullyElector, electionRouter, httpTransport, type Peer } from "../../coordinator/src/bully";
import { claimEpoch } from "../../coordinator/src/fencing";

// Primary-based replication inside one shard.
//
// The three nodes of a shard elect a primary with the same Bully algorithm the coordinators use
// (the node listed last in the shard wins while it is alive). The primary owns a term, claimed from
// a majority of the shard, which is what stops an old primary that was cut off or frozen.
//
// A write: coordinator -> primary -> both secondaries. It succeeds once 2 of the 3 nodes (the
// primary counts as one) hold it, and the primary tells the coordinator which nodes did not answer
// so they can be reconciled. Before a new primary accepts writes it copies the newest version of
// every key from the other nodes. Reads are unchanged: the coordinator still asks a majority.

interface Entry {
  value: unknown;
  version: number;
}

export interface ShardOptions {
  heartbeatMs?: number;
  leaderTimeoutMs?: number;
  victoryWaitMs?: number;
  // How long the primary waits for a secondary. Must be shorter than the coordinator's timeout.
  forwardTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface ShardContext {
  nodeId: string;
  shard: number;
  peers: Peer[];
  data: Map<string, Entry>;
  apply: (key: string, value: unknown, version: number) => Promise<{ applied: boolean; version: number }>;
  term: () => number;
}

export type ShardMember = ReturnType<typeof joinShard>;

export function joinShard(context: ShardContext, options: ShardOptions = {}) {
  const { nodeId, shard, peers, data, apply } = context;
  const { forwardTimeoutMs = 1000, log = (m: string) => console.log(m) } = options;
  const others = peers.filter((p) => p.id !== nodeId);
  const quorum = Math.floor(peers.length / 2) + 1;
  // True once this node, as primary, has caught up with a majority and may accept writes.
  let ready = false;
  let leadership = 0;

  const elector = new BullyElector({
    id: nodeId,
    peers,
    transport: httpTransport,
    role: "storage node",
    claimEpoch: (atLeast) =>
      claimEpoch(
        peers.map((p) => ({ id: p.id, url: p.url, shard })),
        Math.max(atLeast, context.term() + 1),
        { path: "/internal/term" },
      ),
    heartbeatMs: options.heartbeatMs,
    leaderTimeoutMs: options.leaderTimeoutMs,
    victoryWaitMs: options.victoryWaitMs,
    // A monotonic clock: a wall clock that jumps (seen on WSL) must not look like a dead primary.
    now: () => performance.now(),
    log,
    onChange: (leader) => {
      leadership++;
      ready = false;
      if (leader) void catchUp(leadership);
    },
  });

  async function dumpOf(peer: Peer): Promise<Array<[string, unknown, number]> | null> {
    try {
      const res = await fetch(`${peer.url}/internal/dump`, { signal: AbortSignal.timeout(2000) });
      return res.ok ? ((await res.json()) as Array<[string, unknown, number]>) : null;
    } catch {
      return null;
    }
  }

  // Every acknowledged write is on a majority, so a majority (this node and at least one other)
  // is enough to have seen all of them.
  async function catchUp(mine: number): Promise<void> {
    while (mine === leadership && elector.isLeader()) {
      const dumps = (await Promise.all(others.map(dumpOf))).filter((d) => d !== null);
      if (dumps.length >= quorum - 1) {
        for (const dump of dumps) {
          for (const [key, value, version] of dump) {
            const have = data.get(key);
            if (!have || have.version < version) await apply(key, value, version);
          }
        }
        if (mine !== leadership) return;
        ready = true;
        log(`storage node ${nodeId} is the primary of shard ${shard} and accepts writes (term ${context.term()})`);
        return;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  const router = express.Router();
  router.use(electionRouter(elector));

  async function replicate(req: express.Request, res: express.Response, key: string, value: unknown, version: number) {
    const mine = elector.currentEpoch();
    if (mine === undefined || !ready) {
      const leader = elector.status().leader;
      res.status(421).json({ error: "not the primary", primary: leader === nodeId ? null : leader });
      return;
    }

    const local = await apply(key, value, version);
    if (!local.applied) {
      res.json({ ok: true, applied: false, version: local.version });
      return;
    }

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-version": String(version),
      "x-term": String(mine),
    };
    // Passed on, so the secondaries also refuse a coordinator that has been replaced.
    const epoch = req.header("x-epoch");
    if (epoch !== undefined) headers["x-epoch"] = epoch;

    let accepted = 1;
    let newer = 0;
    let staleEpoch: string | null = null;
    let staleTerm = 0;
    const failed: string[] = [];
    // A node the coordinator already knows is down is not waited for.
    const alive = req.header("x-replicas")?.split(",");
    await Promise.all(
      others.filter((p) => !alive || alive.includes(p.id)).map(async (peer) => {
        try {
          const r = await fetch(`${peer.url}/internal/data/${encodeURIComponent(key)}`, {
            method: "PUT",
            headers,
            body: JSON.stringify(value),
            signal: AbortSignal.timeout(forwardTimeoutMs),
          });
          if (r.status === 409) {
            staleEpoch = r.headers.get("x-stale-epoch") ?? staleEpoch;
            staleTerm = Math.max(staleTerm, Number(r.headers.get("x-stale-term") ?? 0));
          }
          if (!r.ok) {
            failed.push(peer.id);
            return;
          }
          const reply = (await r.json()) as { applied?: boolean; version?: number };
          if (reply.applied === false) newer = Math.max(newer, Number(reply.version) || 0);
          else accepted++;
        } catch {
          failed.push(peer.id);
        }
      }),
    );

    if (staleEpoch !== null) {
      res.set("x-stale-epoch", staleEpoch).status(409).json({ error: "stale epoch" });
      return;
    }
    if (staleTerm > 0) {
      elector.stepDown(staleTerm);
      res.status(421).json({ error: "not the primary", primary: null });
      return;
    }
    if (newer > 0) {
      res.json({ ok: true, applied: false, version: newer });
      return;
    }
    if (accepted < quorum) {
      res.status(503).json({ error: `no majority of shard ${shard}`, failed });
      return;
    }
    res.json({ ok: true, applied: true, version, replicas: accepted, failed });
  }

  elector.start();
  return {
    elector,
    router,
    replicate,
    isPrimary: () => ready && elector.isLeader(),
    stop: () => elector.stop(),
  };
}
