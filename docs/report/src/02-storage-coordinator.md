# The distributed storage layer

## Why we built our own

Every record in the system lives in a sharded, replicated key-value store that this project implements. The aim is to understand and demonstrate how distributed data systems work: how data is spread, how copies are kept consistent, how failures are detected and how a node that was away catches up. A ready-made database would have hidden all of that.

The store has nine storage nodes arranged as three shards of three. A coordinator sits in front of them and is the only component services talk to. From a service's point of view the entire layer is one object that implements a small interface.

| Operation | Meaning |
|---|---|
| `get(key)` | Read the newest value of a key |
| `getWithVersion(key)` | Read the value together with its version number |
| `put(key, value)` | Write a value, replicated to a majority |
| `cas(key, expectedVersion, value)` | Write only if the key still has the version the caller read |
| `list(prefix)` | List every key that starts with a prefix, across all shards |
| `delete(key)` | Remove a key (by writing a tombstone) |

Because services see only this interface, tests run the same code against an in-memory store, and the real cluster is exercised separately by tests that start real servers.

## Data model and keys

| Record | Key | Notes |
|---|---|---|
| Request | `request:<uuid>` | One record per request |
| Resource | `resource:<category>:<uuid>` | The category is part of the key |
| Category | `category:<slug>` | Admin-managed; soft-deleted with an `active` flag |
| User | `user:<id>`, `useremail:<email>` | Accounts and the email index |
| Session | `session:<user>:<id>` | Refresh-token sessions, only a hash is stored |
| Notice, OTP, throttle | `notice:`, `otp:`, `throttle:` | Emails sent, verification codes (as HMAC), rate limits |

**Why the category is inside the resource key.** The matcher only needs resources of one category at a time. With the category in the key it can ask for the prefix `resource:water:` and every storage node returns only water resources. The resource id (`<category>-<uuid>`) also contains enough to rebuild the key without a lookup. For this reason a category slug cannot contain a hyphen: the id is split at the first hyphen.

## Sharding

A key is assigned to a shard by hashing it. The hash is djb2 over the characters of the key, kept as an unsigned 32-bit number, and the shard is that number modulo 3.

```
h = 5381
for each character c in key:  h = (h * 33 + code(c)) mod 2^32
shard = h mod 3
```

Hash-based placement spreads keys evenly without a lookup table, and every service and test computes the same answer because the function is deterministic. The trade-off is that changing the number of shards would change the placement of most keys, so the shard count is fixed. Consistent hashing would move only a fraction of keys when shards are added, and is listed under future work.

Listing is the one operation that touches every shard. The coordinator asks each shard for keys with the prefix, requires a quorum from each, keeps the newest version of each key and drops tombstones. If any shard has lost its quorum the whole listing fails with `503`, because returning a partial answer would silently hide data.

## Replication and quorum

Each shard has three nodes. A write is sent to the shard's nodes and succeeds when a majority, two of three, has stored it. A read asks every node that is up, needs at least two answers, and returns the answer with the highest version.

```mermaid
%% caption: A quorum write and read in one shard
sequenceDiagram
  participant C as Coordinator
  participant A as Node A
  participant B as Node B
  participant N as Node C (down)
  C->>A: write key, version 7
  C->>B: write key, version 7
  C--xN: unreachable
  A-->>C: stored
  B-->>C: stored
  Note over C: 2 of 3 acknowledged: success
  C->>A: read key
  C->>B: read key
  A-->>C: version 7
  B-->>C: version 7
  Note over C: 2 answers: return the highest version
```

The write quorum W is 2, the read quorum R is 2 and the number of replicas N is 3. Since W + R > N, any set of nodes a read contacts must overlap with the set that accepted the last acknowledged write. That overlap is what guarantees a read sees the latest acknowledged value.

| Nodes down in a shard | Behaviour |
|---|---|
| 0 | Normal |
| 1 | No visible change; reads and writes still reach a majority |
| 2 or 3 | The shard refuses reads and writes with `503`. Nothing is lost; the data is on disk and returns when a node does |

In the CAP sense the system behaves as CP: without a majority it prefers to return an error over returning possibly stale data. A write is also refused up front when fewer than two nodes are reachable, so it is never left behind on a single node.

## Versions and compare-and-set

Every stored value carries a version number assigned by the coordinator: the largest of the previous version plus one, the current time and any minimum the caller requires. A node ignores a write whose version is older than what it already holds. If a coordinator's clock is behind after a restart, the node answers that it did not apply the write and reports its newer version; the coordinator moves above it and retries up to three times, so a write is never silently dropped.

The race this project must prevent is two matchers seeing the same resource as free and both claiming it. The defence is compare-and-set. The caller reads a record together with its version, decides, and writes back "only if the version is still the one I read". The coordinator serialises every change to one key with a per-key lock and does the read, compare and write inside that lock, so the check is atomic. Of two simultaneous claims exactly one succeeds; the other receives a conflict and tries the next candidate.

For the services this is **optimistic** concurrency: no lock is held while deciding, and conflicts are detected at write time. A helper `updateRecord` wraps the pattern (read, modify, compare-and-set, retry up to ten times on conflict) so that code elsewhere reads naturally.

## Failure detection and node states

Every storage node sends a heartbeat to the coordinators every two seconds. After six seconds of silence a node is marked `down`. A failed call also marks it `down` immediately, without waiting for the timeout.

```mermaid
%% caption: States of a storage node as seen by the coordinator
stateDiagram-v2
  [*] --> syncing: node registers
  syncing --> up: reconciled with its peers
  up --> down: heartbeat missed or call failed
  down --> syncing: heartbeat again / restart detected
```

| State | Serves reads | Receives writes | Meaning |
|---|---|---|---|
| `up` | Yes | Yes | In sync with its peers |
| `syncing` | No | Yes | Alive but not yet verified; must not answer reads |
| `down` | No | No | Unreachable |

The `syncing` state exists because a node that has been away holds old data. It must not answer reads until it has caught up, but it must receive new writes meanwhile so that it does not fall further behind. Each node also generates a random `bootId` at start; a changed `bootId` tells the coordinator the node restarted even if no heartbeat was missed.

## Recovery and reconciliation

When a node returns, the coordinator collects the keys of that node and of its reachable peers. For each key, under that key's lock, the version with the highest number is copied to every node holding an older or missing copy. The rule works in both directions, so a stale copy can never overwrite a newer write. When every key has been reconciled the node becomes `up`. A coordinator that has just won an election starts with every node marked `syncing` and reconciles them all in the same way.

## Deletes and tombstones

Deleting a key writes a marker, `{ "__deleted": true }`, with a version above the current one instead of erasing it. If the key were simply removed, a node that was down during the delete would still hold the old value, and reconciliation would copy it back. The newer tombstone wins instead. Reads treat a tombstone as missing, listings skip it, and the key can be created again later. The cost is that tombstones are never purged; a clean-up job would be needed at scale.

## Primary election inside a shard

The coordinator does not write to all three nodes of a shard itself. Each shard elects a **primary** with the same Bully algorithm used for the coordinators (the node listed last wins while it is alive). The coordinator sends a write to the primary, which stores it, forwards it to the two secondaries and confirms once two of the three hold it.

The primary owns a **term**, claimed from a majority of the shard. Secondaries refuse a write from an older term, so a primary that was replaced while frozen cannot complete a write. A newly elected primary first copies the newest version of every key from the others and only then accepts writes. Reads still ask a majority of nodes. For a few seconds after a primary dies, writes to that shard answer `503` while the election runs. This behaviour is switched on by configuration (`SHARD_PEERS` on the nodes and `SHARD_ELECTION=true` on the coordinators), as set in both Compose and Kubernetes.

## Persistence

| Mode | Switched on by | Behaviour |
|---|---|---|
| Memory | nothing | Lost on restart; used by tests |
| File | `DATA_DIR` | A JSON snapshot written to a temporary file and then renamed, so a crash never leaves a half-written file. Compose volumes and Kubernetes persistent volume claims use this |
| MongoDB Atlas | `MONGODB_URI` (takes priority) | One collection per shard (`shard_0`, `shard_1`, `shard_2`); each node's copy is told apart by a `nodeId` field |

MongoDB is only a persistence back end. Routing, quorum and recovery remain in our code, so each node still holds its own copy and the three-way replication continues to apply. The fencing epochs and shard terms are stored too, so they survive a restart. Each node's `/health` reports which back end it uses.

# The coordinator and leader election

## The coordinator's job

The coordinator is the front door of the storage layer. It receives internal calls from the services, picks the shard, runs the replication and quorum logic, serialises changes to each key, tracks node health and reconciles nodes that return. Its internal API is deliberately small.

| Endpoint | Purpose |
|---|---|
| `POST /internal/nodes/register`, `/heartbeat` | A storage node announces itself and says it is alive |
| `PUT /internal/data/:key` | Replicated write |
| `GET /internal/data/:key` | Quorum read |
| `DELETE /internal/data/:key` | Delete with a tombstone |
| `POST /internal/cas/:key` | Compare-and-set |
| `GET /internal/list?prefix=` | List across all shards |
| `GET /health`, `GET /ready` | Liveness and readiness (ready only on the leader) |
| `GET /cluster/status` | Who leads, and the current epoch |

## Why more than one coordinator

A single coordinator would be a single point of failure: if it died, nothing could be read or written. Three coordinators run, but only one, the leader, serves the internal API. The two followers answer `503` with a header saying they are followers, and the services and storage nodes know all three addresses and try them in turn until one accepts.

## The Bully algorithm

Each coordinator has a fixed priority, its position in the peer list. The highest-priority coordinator that is alive is the leader.

```mermaid
%% caption: Bully election when the leader fails
sequenceDiagram
  participant C1 as Coordinator 1 (low)
  participant C2 as Coordinator 2
  participant C3 as Coordinator 3 (leader, highest)
  C3--xC1: leader stops announcing
  Note over C1: no announcement for 3.5 s
  C1->>C2: ELECTION
  C1->>C3: ELECTION (no answer)
  C2-->>C1: OK (I am higher)
  C2->>C3: ELECTION (no answer)
  Note over C2: nobody higher answered: I win
  C2->>C1: COORDINATOR (I lead)
  C2->>C3: COORDINATOR
  Note over C2: claims a new epoch from the storage nodes
```

A coordinator that finds no leader sends `ELECTION` to every higher-priority one. A higher one that is alive answers `OK` and runs its own election. A coordinator that hears no `OK` has won and announces `COORDINATOR` to all. The leader repeats that announcement every second, and a follower that hears nothing for 3.5 seconds starts a new election. A crashed leader is therefore replaced in about three to four seconds; measured locally, the first write after killing the leader succeeded after 3.4 seconds. When a higher-priority coordinator returns it "bullies" its way back into leadership.

## Fencing tokens: stopping a stale leader

Bully alone can leave two coordinators believing they lead for a moment, for instance when the old leader was frozen or cut off and does not know it was replaced. To make that harmless every leader owns an **epoch**, a number claimed from the storage nodes when it wins.

A node accepts a proposed epoch only if it is higher than any it has accepted before, and the claim needs a majority of all nine nodes, so no two leaders can ever hold the same epoch. Every call from the coordinator to a storage node carries its epoch in an `x-epoch` header. A node refuses an older epoch with `409` and adopts a newer one, saving it to disk or MongoDB first. The first time the new leader touches a node, the old leader is locked out of it. Because every write needs a majority of a shard, an old leader cannot complete any write, and when it is refused it steps down at once. Each request also keeps the epoch it was admitted under, so a request cannot read under one leadership and write under the next.

This was tested with a frozen leader (`SIGSTOP`). On waking, the old leader was refused by the storage nodes, stepped down, and won again only under a new epoch.

## What this design does not do

There is no replicated log (as in Raft or Paxos), so the per-key locks live in the leader's memory and only one coordinator does the work; the standbys add availability, not throughput. The algorithm assumes the coordinators can reach each other. If they cannot, but can still reach storage, they keep fencing each other off: safe, but visible as `503` until the link heals. These limits are listed again in the final chapter.
