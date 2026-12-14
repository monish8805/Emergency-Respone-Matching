// A snapshot of the distributed system for the administrator's live view.
import { REQUEST_PREFIX, RESOURCE_PREFIX, USER_PREFIX, shardFor, type KeyValueStore } from "@emergency/shared";

interface Health {
  leader?: boolean;
  election?: { epoch?: number };
  nodes?: Array<{ id: string; shard: number; status: "up" | "syncing" | "down" }>;
  shards?: Array<{ shard: number; live: number; total: number; quorum: number; primary?: string | null }>;
}

export interface QueueDepths {
  waiting: number;
  retry: number;
  dead: number;
  consumers: number;
}

export async function clusterSnapshot(coordinatorUrls: string[], store: KeyValueStore, queues: () => Promise<QueueDepths>) {
  const health = await Promise.all(
    coordinatorUrls.map(async (url) => {
      try {
        const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) });
        return { name: new URL(url).hostname, body: (await res.json()) as Health };
      } catch {
        return { name: new URL(url).hostname, body: null };
      }
    }),
  );
  // Only the leader's view of the storage nodes is current.
  const leader = health.find((h) => h.body && h.body.leader !== false)?.body;
  const shards = leader?.shards ?? [];

  // Where the records live: hash(key) mod number of shards, the coordinator's own rule.
  const stored = shards.map(() => ({ requests: 0, resources: 0, users: 0 }));
  let counted = shards.length > 0;
  try {
    for (const [name, prefix] of [["requests", REQUEST_PREFIX], ["resources", RESOURCE_PREFIX], ["users", USER_PREFIX]] as const) {
      for (const { key } of counted ? await store.list(prefix) : []) stored[shardFor(key, shards.length)][name]++;
    }
  } catch {
    counted = false; // for a few seconds while a new leader takes over
  }

  return {
    coordinators: health.map(({ name, body }) => ({
      name,
      reachable: body !== null,
      leader: body?.leader === true,
      epoch: body?.election?.epoch ?? null,
    })),
    shards: shards.map((s, i) => ({
      ...s,
      stored: counted ? stored[i] : null,
      nodes: (leader?.nodes ?? []).filter((n) => n.shard === s.shard).map((n) => ({ id: n.id, status: n.status })),
    })),
    queues: await queues().catch(() => null),
  };
}
