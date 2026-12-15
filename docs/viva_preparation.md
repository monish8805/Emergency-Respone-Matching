# Viva Preparation: Distributed Emergency Resource Matching System

## Contents

1. [Project pitch](#1-project-pitch)
2. [Architecture](#2-architecture)
3. [End-to-end flow](#3-end-to-end-flow)
4. [Data model and APIs](#4-data-model-and-apis)
5. [Microservices](#5-microservices)
6. [Sharding](#6-sharding)
7. [Replication, quorum and CAP](#7-replication-quorum-and-cap)
8. [Concurrency and compare-and-set](#8-concurrency-and-compare-and-set)
9. [Failure detection, recovery and deletes](#9-failure-detection-recovery-and-deletes)
10. [Coordinator leader election](#10-coordinator-leader-election)
11. [RabbitMQ](#11-rabbitmq)
12. [Idempotency, pagination and validation](#12-idempotency-pagination-and-validation)
13. [Matching logic](#13-matching-logic)
14. [Persistence](#14-persistence)
15. [Docker](#15-docker)
16. [Kubernetes](#16-kubernetes)
17. [Security](#17-security)
18. [Testing and CI](#18-testing-and-ci)
19. [Failure scenarios](#19-failure-scenarios)
20. [Demonstration](#20-demonstration)
21. [Weaknesses and tough questions](#21-weaknesses-and-tough-questions)
22. [Last-minute revision](#22-last-minute-revision)

---

## 1. Project pitch

### 30 seconds

> We built a distributed system that matches emergency requests (water, food, medicine, transportation, shelter, and any category the admin adds) with available resources. Requests are stored in our own key-value store, split into 3 shards with 3 copies each. Matching runs asynchronously through RabbitMQ. It runs on Docker Compose and Kubernetes, and keeps working when a storage node or service instance fails.

### 2 minutes, add these points

- A **coordinator** routes each key to a shard with `hash(key) mod 3`.
- A write or read needs **2 of 3** nodes (majority quorum).
- A resource is claimed with **compare-and-set**, so competing requests cannot both claim it.
- RabbitMQ uses **manual acknowledgements**, retries and a dead-letter queue.
- A recovered node is **reconciled** before it serves reads.
- On Kubernetes, two coordinators use **leader election**.

### What problem does it solve?

During an emergency many requests arrive at once while resources are limited. The system must not lose a request, must not give one resource to two requests, and must keep running when parts fail.

---

## 2. Architecture

```
Browser ─► Web UI (:3000)
              │ server functions
              ▼
         Request Service (:3005) ──publish──► RabbitMQ ──consume──► Matching Service (:3007)
              │                                                          │
              └──────────────────► Coordinator (:3006) ◄─────────────────┘
                                     hash(key) mod 3
                           ┌───────────────┼───────────────┐
                        Shard 0         Shard 1         Shard 2
                        3 nodes         3 nodes         3 nodes
                                (each node listens on :4000)
```

| Component | Responsibility | Code |
|---|---|---|
| Web UI | Forms, lists, status changes, health panel | [web/src](../web/src) |
| Request Service | Public REST API, validation, publishes match jobs | [app.ts](../services/request-service/src/app.ts) |
| Matching Service | Consumes jobs, claims resources, sweeps stuck requests | [worker.ts](../services/matching-service/src/worker.ts) |
| Coordinator | Routing, replication, quorum, locks, health, recovery | [app.ts](../services/coordinator/src/app.ts) |
| Storage node | Versioned key-value store | [app.ts](../services/storage-node/src/app.ts) |
| Shared library | Types, schemas, hashing, matching, RabbitMQ, store client | [shared/src](../shared/src) |
| RabbitMQ | Work queue, retry queue, dead-letter queue | [rabbit.ts](../shared/src/rabbit.ts) |

### Technology stack

| Area | Used | Why |
|---|---|---|
| Language | TypeScript on Node.js 22 | One language everywhere, shared types between services |
| HTTP | Express | Small and simple REST APIs |
| Validation | Zod | Runtime checks of input with typed results |
| Messaging | RabbitMQ 3.13 with `amqplib` | Durable queues, acknowledgements, dead-lettering |
| UI | TanStack Start, React, TanStack Query | Server functions and polling |
| Storage | Our own key-value store, file or MongoDB persistence | To implement sharding and replication ourselves |
| Tests | Vitest, Supertest, an end-to-end script | Unit, integration and live-system checks |
| Deployment | Docker, Docker Compose, Kubernetes (minikube) | Packaging and orchestration |

---

## 3. End-to-end flow

### Creating and matching a request

1. The user submits the form. The UI server function calls `POST /requests` with an `Idempotency-Key`.
2. The Request Service validates the body with Zod.
3. It stores the record as `PENDING` using a create-only compare-and-set.
4. The coordinator hashes the key, picks a shard and writes to its nodes. At least 2 must accept.
5. The Request Service publishes `{ requestId }` to the queue `match.requests` and waits for the broker's confirm.
6. It replies `201`. Matching has not necessarily happened yet.
7. The Matching Service receives the job and reads the request. If it is not `PENDING`, it skips.
8. It lists resources of that type and ranks the usable ones, nearest first.
9. It claims the best one with compare-and-set (`ASSIGNED`, `assignedRequestId`).
10. It updates the request to `ASSIGNED` with `resourceId`.
11. It acknowledges the message.
12. The UI polls every 3 seconds and shows the new status.

### Request life cycle

```
PENDING ──matcher──► ASSIGNED ──(provider accepts, stays ASSIGNED)──► IN_PROGRESS ──► COMPLETED
                       (IN_PROGRESS and COMPLETED are set by the admin only)
   │                    │              │
   └────────────────────┴──────────────┴──────► CANCELLED
```

- Only the matcher moves `PENDING` to `ASSIGNED`.
- `COMPLETED` and `CANCELLED` are final. Either one releases the resource.
- ASSIGNED may go directly to `COMPLETED`.
- If a busy resource is set to `AVAILABLE` or `UNAVAILABLE`, its request returns to `PENDING` and is queued again.
- Invalid changes return `409` with the allowed next statuses ([transitions.ts](../shared/src/transitions.ts)).

---

## 4. Data model and APIs

### Records ([types.ts](../shared/src/types.ts))

| Request | Resource |
|---|---|
| `id`, `type`, `location`, `details` | `id`, `type`, `location` |
| `status`, `resourceId`, `distanceKm` | `availability`, `status`, `assignedRequestId` |
| `createdAt` | |

- Request statuses: `PENDING`, `ASSIGNED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`.
- Resource statuses: `AVAILABLE`, `ASSIGNED`, `UNAVAILABLE`.

### Keys ([keys.ts](../shared/src/keys.ts))

- Request: `request:<uuid>`
- Resource: `resource:<type>:<uuid>`, with id `<type>-<uuid>`

**Why is the type in the resource key?** The matcher can ask for the prefix `resource:water:` and each storage node returns only water resources. The id alone is also enough to rebuild the key.

### Public API (Request Service)

| Method and path | Purpose | Success |
|---|---|---|
| `POST /requests` | Create a request | 201 (200 on a replay) |
| `GET /requests` | List, paginated, newest first | 200 |
| `GET /requests/:id` | Read one | 200 |
| `PUT /requests/:id/status` | Change status | 200 |
| `POST /resources` | Register a resource | 201 (200 on a replay) |
| `GET /resources` | List, optional `?type=` | 200 |
| `PUT /resources/:id/status` | Change availability or status | 200 |
| `POST /match/:requestId` | Queue matching by hand | 200 |
| `GET /health` | Liveness | 200 |
| `GET /system` | RabbitMQ, coordinator and node health | 200 |

Error codes: `400` invalid input, `404` not found, `409` conflict, `413` body too large, `503` storage or queue unavailable.

### Internal API (Coordinator)

| Method and path | Purpose |
|---|---|
| `POST /internal/nodes/register`, `/heartbeat` | Node says it is alive |
| `PUT /internal/data/:key` | Replicated write |
| `GET /internal/data/:key` | Quorum read |
| `DELETE /internal/data/:key` | Delete using a tombstone |
| `POST /internal/cas/:key` | Compare-and-set |
| `GET /internal/list?prefix=` | List across shards |
| `GET /health`, `GET /ready` | Health, and leader readiness |

---

## 5. Microservices

**Q. Why microservices and not one application?**
Each part has a different job and can fail, restart and scale independently. The API keeps accepting requests while the matcher is down.

**Q. What is the cost of that choice?**
Network calls can fail, deployment is more complex, and data changes across services are not one transaction. We handle this with timeouts, retries, idempotency and compare-and-set.

**Q. Which communication styles do you use?**
Synchronous HTTP (UI to API, services to coordinator, coordinator to storage) and asynchronous messaging (Request Service to Matching Service).

**Q. Why does matching run asynchronously?**
The user gets a fast response, bursts are buffered in the queue, a matcher outage does not lose work, and matchers can be scaled out.

**Q. Do services talk to storage nodes directly?**
No. They only know the coordinator, through the `KeyValueStore` interface ([store.ts](../shared/src/store.ts)). Tests swap in `MemoryStore`.

**Q. Are your services stateless?**
The Request Service, Matching Service and Web keep no durable state, so they scale freely. Storage and RabbitMQ are stateful. The coordinator holds locks and node health in memory.

---

## 6. Sharding

**Q. What is sharding?**
Splitting data across servers so each holds only a part. It spreads storage and load.

**Q. Sharding versus replication?**
Sharding splits **different** data across groups (scalability). Replication keeps **copies** of the same data (availability). We use both: 3 shards × 3 replicas = 9 nodes.

**Q. How do you choose the shard?**
A djb2 hash of the key, modulo 3 ([hash.ts](../shared/src/hash.ts)):

```ts
h = 5381
for each character: h = (h * 33 + charCode) as unsigned 32-bit
shard = h % 3
```

**Q. Why hash-based and not range-based?**
Hashing spreads keys fairly evenly and needs no lookup table. Range sharding supports range scans but can create hotspots.

**Q. What happens if you add a fourth shard?**
`mod 3` becomes `mod 4` and most keys map to a different shard, so data must be moved. We do not support resharding. **Consistent hashing** would move only a fraction of the keys.

**Q. How does listing work if data is spread out?**
The coordinator asks every shard for keys with the prefix, requires a quorum from each, keeps the newest version of each key and removes tombstones. If any shard lacks a quorum, the whole list returns 503.

---

## 7. Replication, quorum and CAP

**Q. How is data replicated?**
The coordinator sends every write in parallel to all nodes of the shard that are not `down`. It succeeds when at least 2 accept ([writeEntry](../services/coordinator/src/app.ts#L101)).

**Q. What is a quorum?**
`floor(N / 2) + 1`. With N = 3 it is 2 ([nodes.ts](../services/coordinator/src/nodes.ts#L58)).

**Q. How does a read work?**
It asks every `up` node, needs at least 2 answers and returns the **highest version** ([readEntry](../services/coordinator/src/app.ts#L73)).

**Q. Why does this give up-to-date reads?**
W = 2, R ≥ 2, N = 3, so **W + R > N**. Any read set overlaps the set that accepted the last acknowledged write.

**Q. How many failures can a shard survive?**
One node. With two down, that shard refuses reads and writes with `503`. Data is not lost and returns when a node does.

**Q. Why three replicas and not two?**
With two, a majority is two, so one failure stops the shard. Three tolerates one failure.

**Q. Where does your system stand in CAP?**
It behaves as **CP**: without a majority it returns an error instead of possibly stale data. It gives up availability for that shard.

**Q. Is this Raft or Paxos?**
No. A central coordinator does quorum replication. Storage nodes do not elect leaders or keep a replicated log.

**Q. What is a version?**
A number assigned by the coordinator: `max(last + 1, current time, required minimum)`. A node ignores a write older than what it holds.

**Q. What if the coordinator's clock is behind after a restart?**
The node answers `applied: false` with its newer version. The coordinator moves above it and retries, up to 3 attempts, so the write is not silently dropped.

**Q. What if a write succeeds on only one node?**
The client gets `503`, but that node may keep the value and it can appear later. There is no rollback. An idempotency key makes the client's retry safe.

---

## 8. Concurrency and compare-and-set

**Q. What is the race condition in this project?**
Two matchers see the same resource as available and both try to assign it.

**Q. How do you prevent it?**
Compare-and-set (CAS): "write only if the version is still the one I read". One succeeds, the other gets `409` and tries the next candidate.

```ts
const won = await store.cas(resourceKey(candidate.id), version, { ...candidate, status: "ASSIGNED", ... });
```

**Q. How is CAS atomic?**
The coordinator runs all changes to one key one at a time with a per-key lock ([withLock](../services/coordinator/src/app.ts#L50)). Inside the lock it reads, compares and writes.

**Q. Optimistic or pessimistic locking?**
For the services it is **optimistic**: no lock is held while deciding, conflicts are detected at write time. The coordinator's short internal lock makes that check atomic.

**Q. What does `updateRecord` do?**
Read, modify, CAS, and retry up to 10 times on conflict ([store.ts](../shared/src/store.ts#L29)).

**Q. Is the claim of a resource and the update of the request one transaction?**
No. They are two separate CAS operations. If the second fails, the matcher releases its claim. If the matcher dies in between, the next attempt finds `assignedRequestId` and completes the assignment. See [section 21](#21-weaknesses-and-tough-questions) for the edge cases.

**Q. Does the per-key lock work with many coordinators?**
No. It lives in one process, which is why only one coordinator is active.

---

## 9. Failure detection, recovery and deletes

**Q. How is a failed node detected?**
1. Each node sends a heartbeat every **2 s**. After **6 s** of silence it is marked `down`.
2. A failed call (2 s timeout) marks it `down` immediately.

**Q. What are the node states?**

| State | Reads | Writes | Meaning |
|---|---|---|---|
| `up` | Yes | Yes | In sync |
| `syncing` | No | Yes | Alive but not yet verified |
| `down` | No | No | Unreachable |

**Q. Why is `syncing` needed?**
A returning node may hold old data. It must not answer reads before reconciliation, but it receives new writes so it does not fall further behind.

**Q. How does reconciliation work?** ([syncNode](../services/coordinator/src/app.ts#L163))
The coordinator collects the keys from the node and its reachable peers. For each key, under that key's lock, the highest version is copied to every node holding an older or missing copy. Then the node becomes `up`.

**Q. What is `bootId`?**
A random id created at each node start. A changed `bootId` tells the coordinator the node restarted, even if no heartbeat was missed.

**Q. How do deletes work?** ([tombstone.ts](../shared/src/tombstone.ts))
A delete writes `{ __deleted: true }` with a newer version.

**Q. Why not remove the key?**
A node that was down during the delete still has the old value. Reconciliation would copy it back. The newer tombstone wins instead.

**Q. Downside of tombstones?**
They are never purged, so storage grows. Production systems clean them up after a safe period.

**Q. Does the public API expose delete?**
No. Delete exists on the internal coordinator and storage APIs.

---

## 10. Coordinator leader election

**Q. Is the coordinator a single point of failure?**
In Compose, yes. On Kubernetes there are 2 pods: one leader and one standby.

**Q. How is the leader chosen?** ([leader.ts](../services/coordinator/src/leader.ts))
Both compete for a Kubernetes `Lease` object. Updates include its `resourceVersion`, so only one concurrent writer succeeds; the other gets `409`.

| Setting | Value |
|---|---|
| Lease duration | 15 s |
| Retry interval | 2 s |
| Leader gives up if it cannot renew for | 9 s (60% of the lease) |

**Q. Why is the renew deadline shorter than the lease?**
So the old leader steps down before another can take over. This avoids **split brain**.

**Q. How does traffic reach only the leader?**
`/ready` returns 200 only on the leader. The Service routes only to ready pods. A non-leader also rejects `/internal` calls with 503.

**Q. What happens after failover?**
The new leader marks every node `syncing` and reconciles them. A graceful shutdown releases the lease immediately; a crash takes up to the lease time to recover.

**Q. Why is only one pod shown as Ready?**
By design: the standby deliberately fails readiness. Liveness uses `/health`, so it is not restarted.

**Q. Is split brain completely impossible?**
No. A frozen process or badly behaving clock could break the assumption. There are no fencing tokens. The storage version check only limits damage.

---

## 11. RabbitMQ

### Topology ([rabbit.ts](../shared/src/rabbit.ts#L65))

| Queue | Purpose |
|---|---|
| `match.requests` | Durable work queue |
| `match.retry` | Failed jobs wait 5 s, then dead-letter back |
| `match.requests.dlq` | Jobs that failed 5 times, or are malformed |

```
publish ─► match.requests ─► consumer ──success──► ack
                ▲                │
                │ after 5 s      │ error (attempt < 5)
                └─ match.retry ◄─┘
                                 │ attempt 5, or malformed
                                 ▼
                          match.requests.dlq
```

**Q. Why use a message queue?**
Decoupling, buffering, reliability and load sharing.

**Q. Which exchange do you use?**
The **default exchange** (`""`), a direct exchange. The routing key is the queue name and every queue is bound to it automatically. We declare no custom exchange or binding.

**Q. Explain exchange, routing key and binding key.**
The exchange routes messages. The publisher sets the routing key. A binding connects a queue to an exchange with a binding key.

**Q. Name the exchange types.**
Direct (exact key), fanout (all bound queues), topic (pattern), headers (header values). We use direct behaviour only.

**Q. A consumer crashes before processing. What happens?**
The message is not acknowledged, so RabbitMQ requeues it when the connection closes and delivers it again. We use manual acks: `ack` is called only after the handler succeeds ([rabbit.ts](../shared/src/rabbit.ts#L231)).

**Q. How is that different from a processing error?**
On an error the process is alive, so our code sends a copy to the retry queue (or DLQ) and then acks the original. On a crash RabbitMQ redelivers by itself.

**Q. What is the delivery guarantee?**
**At-least-once.** Duplicates are possible, so processing must tolerate them. Exactly-once is not provided.

**Q. How do you avoid losing messages?**
Durable queues, persistent messages, publisher confirms, manual acks, a broker volume, and the sweeper.

**Q. What is a publisher confirm?**
The broker's acknowledgement to the publisher that it accepted the message.

**Q. What is `prefetch(1)`?**
A consumer holds at most one unacknowledged message, so work spreads fairly across matchers. The trade-off is lower throughput.

**Q. What is a dead-letter queue?**
A place for messages that cannot be processed, kept for inspection instead of looping or being lost. We do not reprocess it automatically.

**Q. Why does the message carry only the request id?**
The consumer reads the latest state from storage, so it never acts on an old copy.

**Q. What if RabbitMQ is down?**
The request is still stored as `PENDING`. The API answers `201` with `x-match-queued: false`. Publishing is time-limited (5 s) with a 3 s back-off so the API does not hang. The sweeper queues it later.

**Q. What is the sweeper?** ([sweeper.ts](../services/matching-service/src/sweeper.ts))
Every **15 s** it finds requests `PENDING` for at least **10 s** and re-queues those a free resource can serve, or that have a half-finished claim.

**Q. Why not re-queue every pending request?**
Unmatchable requests would be processed again and again, wasting work.

**Q. What are heartbeats here?**
A 10 s AMQP heartbeat detects a silently dead broker connection. Publisher and consumer reconnect.

---

## 12. Idempotency, pagination and validation

**Q. What is idempotency?**
Doing an operation twice has the same effect as doing it once.

**Q. How is it implemented?** ([idempotency.ts](../shared/src/idempotency.ts))
The client sends an `Idempotency-Key`. A SHA-256 hash of it produces the record id, and the record is created only if absent. A repeat returns the existing record with `200` and `idempotent-replay: true`. The same key with different content gives `409`.

**Q. When is it useful?**
Double clicks, client timeouts, and retries after a `503`.

**Q. Is it mandatory?**
No. Without the header, every call creates a new record. The UI always sends one.

**Q. How does pagination work?**
Cursor-based: `?limit=` (default 50, maximum 200) and `?cursor=`. The cursor names the last record seen.

**Q. Why not offset pagination?**
New rows shift offsets, causing repeated or skipped rows.

**Q. Limitation?**
The service still reads all records before slicing. A cursor pointing at a record that no longer matches returns `400`.

**Q. What input is validated?** ([schemas.ts](../shared/src/schemas.ts))
Type from a fixed list, location as valid coordinates or a zone name, details up to 2000 characters, body up to 100 KB.

---

## 13. Matching logic

Code: [match.ts](../shared/src/match.ts), [geo.ts](../shared/src/geo.ts)

A resource is a candidate when:
1. It is `AVAILABLE` with `availability = true`.
2. Its type equals the request type.
3. Its location fits.

| Request and resource location | Rule |
|---|---|
| Both coordinates | Within `MATCH_RADIUS_KM` (default 5 km), nearest first |
| Both zone names | Same name, ignoring case and outer spaces |
| One of each | Never match |

**Q. How is distance calculated?**
The **haversine formula**: great-circle distance on a sphere of radius 6371 km. It is straight-line distance, not road distance.

**Q. What if there is no match?**
The job is acknowledged, the request stays `PENDING`, and the sweeper queues it when a suitable resource appears.

**Q. Is there priority?**
No. There is no urgency or quantity field. One resource serves one request at a time.

**Q. How would you scale the search?**
A spatial index such as geohash or an R-tree, instead of scanning all resources of a type.

---

## 14. Persistence

| Mode | Enabled by | Behaviour |
|---|---|---|
| Memory | Nothing set | Lost on restart |
| File | `DATA_DIR` | JSON snapshot, written to a temporary file then renamed |
| MongoDB | `MONGODB_URI` (takes priority) | One collection per shard, each node's copy marked by `nodeId` |

**Q. Why write to a temporary file and rename?**
Rename replaces the file in one step, so a crash does not leave a half-written file.

**Q. If you use MongoDB, why still shard and replicate?**
MongoDB is only the persistence backend. Routing, quorum and recovery stay in our coordinator and nodes. All nodes then depend on one MongoDB cluster.

**Q. Disadvantage of the file mode?**
The whole snapshot is rewritten on every write, which does not scale.

**Q. Is the MongoDB path tested?**
The project report says the Atlas connection is not exercised by the automated tests.

---

## 15. Docker

**Q. Image versus container?**
An image is a read-only package. A container is a running instance of it.

**Q. Virtual machine versus container?**
A VM runs its own operating system kernel. Containers share the host kernel and are lighter.

**Q. How are your images built?**
Four backend Dockerfiles on `node:22-alpine`, running TypeScript with `tsx`. The web Dockerfile is **multi-stage**: one stage builds, the final stage contains only the output.

**Q. Why does the backend build context use the repository root?**
The services import the `shared` workspace.

**Q. What does Docker Compose run?**
14 containers: RabbitMQ, coordinator, 9 storage nodes, Request Service, Matching Service and Web.

**Q. How do containers find each other?**
By service name through Compose's network DNS, for example `http://coordinator:3006`.

**Q. What do `depends_on` with `service_healthy` do?**
They delay startup until the dependency passes its health check.

**Q. What are volumes for?**
Data for each storage node and RabbitMQ survives container replacement.

**Q. What is the restart policy?**
`unless-stopped`. Crashed containers restart. `docker kill` or `docker stop` counts as manual, so start them yourself.

**Q. Which ports are public?**
Web `3000` and API `3005`. Others are bound to `127.0.0.1`: coordinator `3006`, matcher `3007`, storage `4001`-`4009`, RabbitMQ `5672` and `15672`.

---

## 16. Kubernetes

### Manifests ([k8s](../k8s))

| File | Content |
|---|---|
| `00-namespace` | Namespace `emergency` |
| `01-config` | ConfigMap |
| `10-rabbitmq` | StatefulSet, volume, Service |
| `20-coordinator`, `21-coordinator-rbac` | Deployment, Service, ServiceAccount, Role, RoleBinding |
| `30-storage` | 3 headless Services and 3 StatefulSets |
| `40`, `41`, `50` | Request Service, Matching Service, Web |
| `60-disruption-budgets` | PodDisruptionBudgets |
| `70-autoscaling` | HorizontalPodAutoscalers |
| `80-network-policies` | Ingress restrictions |

### Replicas

| Workload | Kind | Replicas | Autoscaling |
|---|---|---|---|
| Request Service | Deployment | 2 | 2-6 |
| Matching Service | Deployment | 1 | 1-4 |
| Web | Deployment | 1 | 1-4 |
| Coordinator | Deployment | 2 | No |
| Storage | 3 StatefulSets | 3 each | No |
| RabbitMQ | StatefulSet | 1 | No |

**Q. Pod, Deployment, Service?**
A Pod runs one or more containers. A Deployment manages replicated pods and rolling updates. A Service gives them a stable network address.

**Q. Deployment versus StatefulSet?**
A StatefulSet gives each pod a stable name and its own volume (`storage-s0-0`). Deployments suit interchangeable stateless pods.

**Q. What is a headless Service?**
`clusterIP: None`. DNS resolves individual pods, which lets the coordinator address each storage node. `publishNotReadyAddresses` keeps them resolvable before they are ready.

**Q. ClusterIP versus NodePort?**
ClusterIP is internal only. NodePort exposes a port on the node: Web `30000`, API `30005`.

**Q. Readiness versus liveness probe?**
Readiness controls whether a pod receives traffic. Liveness restarts a broken container.

**Q. ConfigMap versus Secret?**
ConfigMap holds non-secret settings. Secret holds credentials. Secrets are only base64-encoded by default, not necessarily encrypted.

**Q. Requests versus limits?**
Requests are used for scheduling. Limits cap usage.

**Q. How does the HPA work?**
metrics-server reports CPU. The HPA adds or removes pods to keep average use near 60% of the requested CPU. Scale-down waits 120 s.

**Q. Why not autoscale storage?**
The shard layout is part of key routing. Adding nodes needs configuration and data handling.

**Q. What is a PodDisruptionBudget?**
It limits voluntary disruptions, such as a node drain. At most one node of a shard may be unavailable. It does not prevent crashes.

**Q. What is pod anti-affinity?**
A preference to place replicas of a shard on different machines. It is "preferred", so single-node minikube can still schedule them.

**Q. What does a NetworkPolicy do?**
Our default denies incoming traffic, then allows only required paths. It needs an enforcing network plugin, so the script starts minikube with Calico.

**Q. Why `imagePullPolicy: Never`?**
Images are built directly inside minikube, with no registry.

**Q. Why might a deleted storage pod never show as `down`?**
It can be recreated before the 6 s timeout. Scale the StatefulSet to 2 to make the failure visible.

---

## 17. Security

| Implemented | Missing |
|---|---|
| Containers run as non-root | API authentication and authorization |
| Linux capabilities dropped, no privilege escalation | TLS between services and for users |
| NetworkPolicies | Authentication on internal APIs and storage nodes |
| Random RabbitMQ password stored in a Secret (Kubernetes) | Rate limiting |
| Zod validation and body size limits | Audit logging |
| Least-privilege RBAC for the coordinator | |
| Internal ports bound to localhost (Compose) | |

**Q. How would you add authentication?**
JWT or API keys at the Request Service, with roles for requesters, volunteers and administrators. Add TLS, and mutual TLS between services.

---

## 18. Testing and CI

| Area | Test file |
|---|---|
| API and life cycle | `services/request-service/test/app.test.ts`, `lifecycle.test.ts` |
| Matching worker and sweeper | `services/matching-service/test/worker.test.ts` |
| Sharding, quorum, CAS, recovery, delete | `services/coordinator/test/cluster.test.ts` |
| Node states | `services/coordinator/test/nodes.test.ts` |
| Leader election | `services/coordinator/test/leader.test.ts` |
| Storage node | `services/storage-node/test/app.test.ts` |
| Hash, geo, keys, match, store, transitions, RabbitMQ | `shared/test/` |
| Live system | `scripts/e2e.mjs` |

```bash
npm test
npm run typecheck
RABBITMQ_URL=amqp://localhost:5672 npm test    # includes live-broker tests
MODE=compose node scripts/e2e.mjs              # against a running Compose stack
```

- The project report records 190 passed and 6 skipped. Run the tests yourself before quoting numbers.
- **CI** ([ci.yml](../.github/workflows/ci.yml)): on pushes to `main` and on pull requests, GitHub Actions runs `npm ci`, typecheck and tests. It does not build images or deploy.

**Q. Unit, integration and end-to-end tests?**
Unit tests check one piece. Integration tests check pieces together, such as the coordinator with real storage servers. End-to-end tests check the running system.

---

## 19. Failure scenarios

| Failure | Effect | Recovery |
|---|---|---|
| 1 storage node in a shard | No effect for clients | Reconciled on return |
| 2 nodes in a shard | That shard returns 503, and full lists fail | Returns when a node does |
| Matching Service down | Requests stay `PENDING`, jobs wait in the queue | Processed on restart |
| Matcher crashes mid-job | Unacked message redelivered | A half claim is completed if the request is still `PENDING` |
| RabbitMQ down | Requests accepted, not queued | Sweeper queues them later |
| Storage unavailable during matching | Job retried 5 times, then DLQ | Sweeper can re-queue it if still pending |
| One Request Service pod | Other pod serves | Kubernetes recreates it |
| Coordinator leader (Kubernetes) | Short outage | Standby takes the lease |
| Coordinator (Compose) | Data operations fail | Container restarts after a crash |
| Duplicate submit | One record with an idempotency key | Automatic |

---

## 20. Demonstration

The full script is in [DEMO.md](DEMO.md). A short Docker Compose version:

```bash
docker compose up --build
# UI: http://localhost:3000    RabbitMQ: http://localhost:15672
```

1. Register a `water` resource at `12.97, 77.59`.
2. Create a `water` request at the same place. Show it becoming `ASSIGNED`.
3. Stop the matcher: `docker compose stop matching-service`.
4. Register a resource and create a request. Show it `PENDING` and the job in `match.requests`.
5. Start it: `docker compose start matching-service`. Show it matched.
6. Stop a storage node: `docker compose kill storage-s0-a`.
7. Show the health panel as degraded, and create another request.
8. Recover: `docker compose start storage-s0-a`.
9. Show the reconciliation message: `docker compose logs coordinator`.

Tips:
- Rehearse once on the machine you will use.
- Step 4 shows queued work. It does not show redelivery of a message already being processed.

---

## 21. Weaknesses and tough questions

Answer these directly. Explain the cause and the fix.

### Design limitations

| Limitation | Possible improvement |
|---|---|
| One active coordinator, a bottleneck | Partition coordinator responsibility, or use consensus per shard |
| Ordering relies on in-memory locks | Conditional writes at replicas, fencing tokens, Raft |
| Fixed 3 shards | Consistent hashing with data migration |
| Single RabbitMQ instance | A RabbitMQ cluster with quorum queues |
| Partial writes are not rolled back | Two-phase commit or a consensus log |
| Lists scan all shards, then paginate | Secondary indexes and per-shard cursors |
| UI polls every 3 s | WebSockets or server-sent events |
| Tombstones never purged | Scheduled cleanup |
| No authentication | JWT or API keys |
| CPU-based matcher autoscaling | Scale on queue length, for example with KEDA |
| No central monitoring | Prometheus, Grafana, tracing |
| Not deployed to a cloud | Managed Kubernetes and an image registry |

### Known edge cases in the code

These come from reading the code. They have not been reproduced in a test.

**1. Two copies of the same job processed at the same time.**
Duplicates can come from the sweeper or from a redelivered message. With two or more matchers, matcher B may see the claim matcher A just made and treat it as left over from a crash. Both then try to update the request. One wins; the loser releases the claim, which is the same resource the winner assigned ([worker.ts](../services/matching-service/src/worker.ts#L76)). The request would show `ASSIGNED` while the resource is `AVAILABLE`, so it could be given to a second request.
*Fix:* when the request update fails, re-read the request and release the resource only if the request does not point to it.
*Say:* "Sequential redelivery is safe. Concurrent duplicates have a narrow race."

**2. Cancel plus crash.**
A matcher claims a resource and crashes. The request is cancelled before redelivery. The redelivered job is skipped because the request is not `PENDING`, so the resource stays claimed.
*Fix:* a cleanup pass that releases resources owned by finished requests. Manual workaround: set the resource to `AVAILABLE`.

**3. Crash between finishing a request and releasing its resource.**
The two writes are separate. Sending the same status again repairs it, but nothing does so automatically ([app.ts](../services/request-service/src/app.ts#L164)).

**4. A message that crashes the process every time.**
Our attempt counter increases only on handled errors, so such a message would be redelivered repeatedly. A quorum queue with a delivery limit would stop it.

### Likely cross-questions

**Q. What would you change first?**
Fix the duplicate-job race, add authentication, then remove the single points of failure.

**Q. Can your system lose data?**
An acknowledged write is on at least 2 nodes and survives one node failure. In memory-only mode, or if the stored volumes are destroyed, data can be lost.

**Q. Is your system strongly consistent?**
For acknowledged single-key operations with one active coordinator, quorum overlap returns the latest value. There are no multi-key transactions, and partial writes can surface later.

**Q. How would you handle 10 times the load?**
Add API and matcher replicas first. Then address the coordinator, full scans and snapshot persistence.

---

## 22. Last-minute revision

### Numbers

| Item | Value |
|---|---|
| Shards × replicas | 3 × 3 = 9 nodes |
| Quorum | 2 of 3 |
| Node heartbeat / timeout | 2 s / 6 s |
| Coordinator to node timeout | 2 s |
| Match radius | 5 km |
| Retry delay / attempts | 5 s / 5 |
| Prefetch | 1 |
| Sweep interval / minimum age | 15 s / 10 s |
| Lease / renew deadline | 15 s / 9 s |
| Page size default / maximum | 50 / 200 (UI uses 25) |
| UI polling | 3 s |
| HPA CPU target | 60% |
| Ports | Web 3000, API 3005, Coordinator 3006, Matcher 3007, Storage 4000 |

### One-line definitions

| Term | Definition |
|---|---|
| Sharding | Splitting data across groups of servers |
| Replication | Keeping copies of data |
| Quorum | Minimum number of nodes that must agree |
| CAP | During a network partition, choose consistency or availability |
| CAS | Write only if the value has not changed |
| Idempotency | Repeating has no extra effect |
| ACK | Consumer confirms successful processing |
| DLQ | Queue for messages that cannot be processed |
| Publisher confirm | Broker confirms it accepted a publish |
| Heartbeat | Periodic "I am alive" signal |
| Reconciliation | Bringing replicas back to the same data |
| Tombstone | Versioned marker for a deleted key |
| Leader election | Choosing one active instance |
| Split brain | Two instances both acting as leader |
| HPA | Automatic pod scaling |

### Five answers to know by heart

1. **No double claim:** versioned compare-and-set on the resource (mention the duplicate-job edge case if asked about guarantees).
2. **Node failure:** 2 of 3 quorum keeps the shard working.
3. **Recovery:** `syncing`, reconcile by highest version, then `up`.
4. **Consumer crash:** no ack, so RabbitMQ redelivers.
5. **Broker outage:** request stored as `PENDING`, sweeper queues it later.


## 23. Newer features (categories, maps, delivery)

**Q. Who assigns a resource to a request?** Only the matcher, automatically. We removed manual matching on purpose: the admin cannot assign or change a provider's resource. After a provider **accepts**, the request stays `ASSIGNED`; only the **admin** moves it to `IN_PROGRESS` and `COMPLETED`, and not before the provider has accepted (`409`). The provider can accept or decline but never change a stage.

**Q. What if a provider declines?** The request goes back to `PENDING` and that resource is not offered for it again for **24 hours** (`declinedAt` is stored; `DECLINE_RETRY_HOURS` changes it). After that the sweeper offers it again if the resource is free ([match.ts](../shared/src/match.ts), [sweeper.ts](../services/matching-service/src/sweeper.ts)).

**Q. How are categories dynamic?** Each is a record `category:<slug>` in the same quorum store. The admin adds, deletes (soft, `active:false`), restores, and permanently erases only categories that no request or resource ever used. A deleted category disappears from the forms but old requests keep it, so history stays intact. The server enforces it (`400` for a deleted category on new requests and resources). The five defaults are created once, with a marker so an erased default does not come back.

**Q. Why OpenStreetMap and not Google Maps?** It is free, needs no API key or billing account, and has nothing secret to leak into the browser. We use Leaflet for the map and Nominatim for place search; the backend still stores coordinates and measures distance with the haversine formula ([geo.ts](../shared/src/geo.ts)).

**Q. What does the public feed reveal?** Only the type, severity, status, a general area name (city or zone level), an approximate position rounded to about 10 km and the time. Never names, details, contacts, the street or exact coordinates; a test checks this. Free resources are shown the same way.

**Q. Where do place names come from?** The form's search or a reverse lookup of a clicked point. The name is stored in an optional `place` field for display; matching uses only the coordinates.
