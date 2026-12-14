import express from "express";
import { httpErrorMessage, TOMBSTONE } from "@emergency/shared";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Peer } from "../../coordinator/src/bully";
import { joinShard, type ShardMember, type ShardOptions } from "./replication";

export interface Entry {
  value: unknown;
  version: number;
}

export interface StorageOptions {
  // When set, the data is written here on every change and reloaded on start.
  dataFile?: string;
  // Entries loaded from an external store (MongoDB) before the app starts.
  initial?: Array<[string, Entry]>;
  // Called after every applied write so an external store (MongoDB) can save the entry.
  onWrite?: (key: string, entry: Entry) => Promise<void>;
  // Reported on /health.
  backend?: string;
  // Fencing: the highest coordinator epoch this node has accepted, loaded from an external store
  // (MongoDB), and a callback that saves a new one. With dataFile it is kept next to the data file.
  initialEpoch?: number;
  onEpoch?: (epoch: number) => Promise<void>;
  // The same for the shard term: the highest primary this node has accepted (see replication.ts).
  initialTerm?: number;
  onTerm?: (term: number) => Promise<void>;
}

// One storage node: a versioned key-value store exposed over HTTP.
// Every write carries a version from the coordinator. A write older than what the
// node already holds is ignored, so a late or replayed write can never undo a newer one.
export function createStorageApp(nodeId: string, shard: number, options: StorageOptions = {}) {
  const data = new Map<string, Entry>();
  const { dataFile, initial, onWrite, backend, onEpoch, onTerm } = options;
  if (initial) for (const [key, entry] of initial) data.set(key, entry);

  if (dataFile) {
    mkdirSync(dirname(dataFile), { recursive: true });
    if (existsSync(dataFile)) {
      const saved = JSON.parse(readFileSync(dataFile, "utf8")) as Array<[string, Entry]>;
      for (const [key, entry] of saved) data.set(key, entry);
    }
  }

  // Writes are serialized and go through a temp file + rename, so a crash never leaves a torn file.
  let writing: Promise<void> = Promise.resolve();
  const persist = (): Promise<void> => {
    if (!dataFile) return Promise.resolve();
    const snapshot = JSON.stringify([...data.entries()]);
    const next = writing.then(async () => {
      await writeFile(`${dataFile}.tmp`, snapshot);
      await rename(`${dataFile}.tmp`, dataFile);
    });
    writing = next.catch(() => {});
    return next;
  };

  // ---- fencing ----
  // Every elected coordinator leader owns a unique epoch (see services/coordinator/src/fencing.ts).
  // The node remembers the highest epoch it has seen and refuses requests from an older one, so a
  // coordinator that lost leadership (paused, partitioned) cannot change data after a new leader
  // has reached this node. Saved before it is acted on, so a restart cannot forget a promise.
  const epochFile = dataFile ? `${dataFile}.epoch` : undefined;
  let epoch = options.initialEpoch ?? 0;
  if (epochFile && existsSync(epochFile)) epoch = Number(readFileSync(epochFile, "utf8")) || 0;
  let savingEpoch: Promise<void> = Promise.resolve();
  const saveEpoch = (value: number): Promise<void> => {
    const next = savingEpoch.then(async () => {
      if (epochFile) {
        await writeFile(`${epochFile}.tmp`, String(value));
        await rename(`${epochFile}.tmp`, epochFile);
      }
      if (onEpoch) await onEpoch(value);
    });
    savingEpoch = next.catch(() => {});
    return next;
  };

  // ---- shard term ----
  // Every shard primary owns a term, claimed from a majority of the shard. A node refuses writes
  // forwarded by a primary with an older term, so a replaced primary cannot reach a majority.
  const termFile = dataFile ? `${dataFile}.term` : undefined;
  let term = options.initialTerm ?? 0;
  if (termFile && existsSync(termFile)) term = Number(readFileSync(termFile, "utf8")) || 0;
  let savingTerm: Promise<void> = Promise.resolve();
  const saveTerm = (value: number): Promise<void> => {
    const next = savingTerm.then(async () => {
      if (termFile) {
        await writeFile(`${termFile}.tmp`, String(value));
        await rename(`${termFile}.tmp`, termFile);
      }
      if (onTerm) await onTerm(value);
    });
    savingTerm = next.catch(() => {});
    return next;
  };

  // Set by joinShard() below. Without it the node takes writes only from the coordinator, as before.
  let member: ShardMember | undefined;

  const app = express();
  app.use(express.json({ limit: "1mb" }));

  // Election messages between the three nodes of the shard. Not under /internal: no epoch check.
  app.use("/cluster", (req, res, next) => {
    if (member) return member.router(req, res, next);
    res.status(404).json({ error: "shard election is not enabled" });
  });

  // A new leader claims its epoch here. Accepted only if strictly higher than any epoch seen, so two
  // candidates can never both get a majority of nodes to accept the same epoch.
  app.post("/internal/epoch", async (req, res) => {
    const proposed = Number(req.body?.epoch);
    if (!Number.isInteger(proposed) || proposed < 1) {
      res.status(400).json({ error: "epoch (positive integer) is required" });
      return;
    }
    if (proposed <= epoch) {
      res.json({ accepted: false, epoch });
      return;
    }
    epoch = proposed;
    await saveEpoch(proposed);
    res.json({ accepted: true, epoch });
  });

  app.get("/internal/epoch", (_req, res) => {
    res.json({ epoch });
  });

  // A candidate primary claims its term here, like a coordinator claims its epoch above.
  app.post("/internal/term", async (req, res) => {
    const proposed = Number(req.body?.epoch);
    if (!Number.isInteger(proposed) || proposed < 1) {
      res.status(400).json({ error: "epoch (positive integer) is required" });
      return;
    }
    if (proposed <= term) {
      res.json({ accepted: false, epoch: term });
      return;
    }
    term = proposed;
    await saveTerm(proposed);
    res.json({ accepted: true, epoch: term });
  });

  // Every other /internal call may carry x-epoch. Older than ours: refused with 409 and the current
  // epoch in x-stale-epoch, which tells that coordinator it is no longer the leader. Newer: adopted,
  // so the first contact from a new leader fences off the old one. No header: allowed (a single
  // coordinator without election, as in the tests).
  app.use("/internal", async (req, res, next) => {
    const header = req.header("x-epoch");
    if (header === undefined) return next();
    const theirs = Number(header);
    if (!Number.isInteger(theirs)) {
      res.status(400).json({ error: "x-epoch must be an integer" });
      return;
    }
    if (theirs < epoch) {
      res.set("x-stale-epoch", String(epoch)).status(409).json({ error: "stale epoch", epoch });
      return;
    }
    if (theirs > epoch) {
      epoch = theirs;
      await saveEpoch(theirs);
    }
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ ok: true, nodeId, shard, keys: data.size, epoch, term, primary: member?.elector.isLeader() ?? false, persistent: Boolean(dataFile || onWrite), backend: backend ?? (dataFile ? "file" : "memory") });
  });

  // Used by the coordinator to reconcile a node that has just recovered: [key, value, version].
  // With ?prefix=... only the keys starting with it are returned, so a caller that wants one kind
  // of record does not have to receive (and then throw away) everything else.
  app.get("/internal/dump", (req, res) => {
    const prefix = typeof req.query.prefix === "string" ? req.query.prefix : "";
    res.json(
      [...data.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, e]) => [key, e.value, e.version]),
    );
  });

  app.get("/internal/data/:key", (req, res) => {
    const entry = data.get(req.params.key);
    if (!entry) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.set("x-version", String(entry.version));
    res.json(entry.value);
  });

  // Stores a value (or a tombstone) unless the node already holds a newer version.
  async function apply(key: string, value: unknown, version: number) {
    const existing = data.get(key);
    if (existing && existing.version > version) return { ok: true, applied: false, version: existing.version };
    const entry = { value, version };
    data.set(key, entry);
    await persist();
    if (onWrite) await onWrite(key, entry);
    return { ok: true, applied: true, version };
  }

  app.put("/internal/data/:key", async (req, res) => {
    if (req.body === undefined) {
      res.status(400).json({ error: "JSON body required" });
      return;
    }
    const version = Number(req.header("x-version"));
    if (!Number.isFinite(version)) {
      res.status(400).json({ error: "x-version header required" });
      return;
    }
    // A write forwarded by the shard primary carries its term. An older term is refused.
    const header = req.header("x-term");
    if (header !== undefined) {
      const theirs = Number(header);
      if (!Number.isInteger(theirs)) {
        res.status(400).json({ error: "x-term must be an integer" });
        return;
      }
      if (theirs < term) {
        res.set("x-stale-term", String(term)).status(409).json({ error: "stale term", term });
        return;
      }
      if (theirs > term) {
        term = theirs;
        await saveTerm(theirs);
      }
    }
    res.json(await apply(req.params.key, req.body, version));
  });

  // The coordinator's write entry point when shards elect a primary: only the primary accepts it,
  // forwards it to the two secondaries and answers for the shard (see replication.ts).
  app.put("/internal/replicate/:key", async (req, res) => {
    if (!member) {
      res.status(404).json({ error: "shard election is not enabled" });
      return;
    }
    const version = Number(req.header("x-version"));
    if (req.body === undefined || !Number.isFinite(version)) {
      res.status(400).json({ error: "JSON body and x-version header required" });
      return;
    }
    await member.replicate(req, res, req.params.key, req.body, version);
  });

  // Deleting writes a tombstone at the given version (see shared/src/tombstone.ts).
  app.delete("/internal/data/:key", async (req, res) => {
    const version = Number(req.header("x-version"));
    if (!Number.isFinite(version)) {
      res.status(400).json({ error: "x-version header required" });
      return;
    }
    res.json(await apply(req.params.key, TOMBSTONE, version));
  });

  app.get("/", (_req, res) => res.json({ service: "storage-node", nodeId, shard }));

  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: httpErrorMessage(status, "1mb") });
  });

  return {
    app,
    data,
    epoch: () => epoch,
    term: () => term,
    // Starts taking part in the shard's primary election. Call once the node is listening.
    // `peers` are all three nodes of the shard, this one included, lowest priority first.
    joinShard(peers: Peer[], shardOptions?: ShardOptions) {
      member = joinShard({ nodeId, shard, peers, data, apply, term: () => term }, shardOptions);
      return member;
    },
  };
}
