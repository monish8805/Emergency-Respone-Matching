import type { NodeConfig } from "@emergency/shared";

// Fencing tokens.
//
// The Bully algorithm picks a leader but cannot by itself stop two coordinators from acting as
// leader at the same time (a paused or partitioned old leader does not know it was replaced). So
// every leader also owns an epoch: a number no other leader has ever had, and higher than every
// earlier one. It is sent as x-epoch on every call to a storage node, and a node refuses calls
// carrying an epoch lower than the highest it has seen (storage-node/src/app.ts). As soon as the new
// leader has talked to a node, the old leader can no longer change anything on it, and since a
// write needs a majority of a shard, it can no longer complete any write at all.
//
// Uniqueness comes from the claim: a candidate proposes an epoch to every storage node, a node
// accepts only an epoch strictly higher than any it has accepted before, and the claim succeeds only
// when a majority of ALL storage nodes accepted it. Two candidates proposing the same number cannot
// both get a majority (they would need a common node to accept it twice).

export interface ClaimOptions {
  timeoutMs?: number;
  attempts?: number;
  // Where the number is claimed. A shard primary claims its term at /internal/term.
  path?: string;
}

type Reply = { accepted: boolean; epoch: number } | null;

async function propose(node: NodeConfig, path: string, epoch: number, timeoutMs: number): Promise<Reply> {
  try {
    const res = await fetch(`${node.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ epoch }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { accepted?: boolean; epoch?: number };
    return { accepted: body.accepted === true, epoch: Number(body.epoch) || 0 };
  } catch {
    return null;
  }
}

// Claims an epoch of at least `atLeast`. Returns the epoch won, or null when no majority of storage
// nodes could be reached (the caller retries later). Losing to a higher epoch already stored just
// means proposing above it.
export async function claimEpoch(
  nodes: NodeConfig[],
  atLeast: number,
  { timeoutMs = 1500, attempts = 5, path = "/internal/epoch" }: ClaimOptions = {},
): Promise<number | null> {
  const majority = Math.floor(nodes.length / 2) + 1;
  let proposal = Math.max(1, atLeast);
  for (let i = 0; i < attempts; i++) {
    const replies = await Promise.all(nodes.map((n) => propose(n, path, proposal, timeoutMs)));
    const answered = replies.filter((r): r is NonNullable<Reply> => r !== null);
    if (answered.filter((r) => r.accepted).length >= majority) return proposal;
    if (answered.length < majority) return null;
    proposal = Math.max(proposal, ...answered.map((r) => r.epoch)) + 1;
  }
  return null;
}
