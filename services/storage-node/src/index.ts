import { randomUUID } from "node:crypto";
import { createStorageApp, type StorageOptions } from "./app";
import { connectMongo } from "./mongo";

const nodeId = process.env.NODE_ID ?? "node-local";
const shard = Number(process.env.SHARD ?? 0);
const port = Number(process.env.PORT ?? 4000);
// One URL, or several separated by commas (one per coordinator). Heartbeats go to all of them;
// only the elected leader acts on them, and every coordinator then knows the node is alive.
const coordinatorUrls = (process.env.COORDINATOR_URL ?? "http://localhost:3006")
  .split(",")
  .map((u) => u.trim())
  .filter(Boolean);
const heartbeatMs = Number(process.env.HEARTBEAT_MS ?? 2000);
// Optional: keep data on disk (mount a volume here) so a restart does not lose it.
const dataDir = process.env.DATA_DIR;
// Optional: keep data in MongoDB (Atlas). Takes priority over DATA_DIR when set.
const mongoUri = process.env.MONGODB_URI;
const mongoDb = process.env.MONGODB_DB ?? "emergency";

// A new bootId on every start lets the coordinator notice a restart and resync.
const bootId = randomUUID();

const options: StorageOptions = {};
if (mongoUri) {
  const mongo = await connectMongo(mongoUri, mongoDb, nodeId, shard);
  options.initial = mongo.initial;
  options.onWrite = mongo.onWrite;
  options.initialEpoch = mongo.initialEpoch;
  options.onEpoch = mongo.onEpoch;
  options.initialTerm = mongo.initialTerm;
  options.onTerm = mongo.onTerm;
  options.backend = "mongodb";
} else if (dataDir) {
  options.dataFile = `${dataDir}/${nodeId}.json`;
}

// SHARD_PEERS lists the three nodes of this shard, lowest priority first:
//   [{"id":"s0-a","url":"http://storage-s0-a:4000"}, ...]
// With it they elect a primary (replication.ts). Without it the node only answers the coordinator.
const shardPeers = JSON.parse(process.env.SHARD_PEERS ?? "[]") as Array<{ id: string; url: string }>;

const storage = createStorageApp(nodeId, shard, options);
let member: ReturnType<typeof storage.joinShard> | undefined;
storage.app.listen(port, () => {
  if (shardPeers.length > 0) member = storage.joinShard(shardPeers);
  console.log(
    `storage ${nodeId} (shard ${shard}) on :${port}, ` +
      (mongoUri ? `persisting to MongoDB db "${mongoDb}" collection shard_${shard}` : dataDir ? `persisting to ${dataDir}` : "memory only"),
  );
});

setInterval(() => {
  for (const url of coordinatorUrls) {
    fetch(`${url}/internal/nodes/heartbeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      // The coordinator sends writes to whichever node reports itself as primary.
      body: JSON.stringify({ id: nodeId, bootId, primary: member?.isPrimary() ?? false, term: storage.term() }),
      signal: AbortSignal.timeout(1000),
    }).catch((err) => {
      // With several coordinators one being down is normal; only log when there is a single one.
      if (coordinatorUrls.length === 1) console.error(`heartbeat to ${url} failed: ${String(err)}`);
    });
  }
}, heartbeatMs);
