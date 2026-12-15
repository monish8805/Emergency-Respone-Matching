# Distributed Emergency Resource Matching System 

A containerized system that matches emergency requests (water, food, medicine, transportation, shelter, and any category the administrator adds, such as ambulance or hospital) with available resources, with maps and place search. Storage is sharded and replicated, matching runs asynchronously through RabbitMQ, and the whole thing runs on Docker Compose or Kubernetes (minikube).

## Architecture:

```
Browser ─► Web UI (TanStack Start, :3000)
              │ server functions
              ▼
         Auth Service (:3008) ◄── sign-in ── Web server ── Bearer token ──┐
                                                                         ▼
         Request Service (:3005) ──publish──► RabbitMQ ──consume──► Matching Service (:3007 health)
              │                                                          │
              └──────────────────────► Coordinator ×3 (:3006) ◄──────────┘
                                   Bully election: one leader, fenced by epoch
                                        hash(key) mod 3
                              ┌───────────┼───────────┐
                         Shard 0      Shard 1      Shard 2
                        3 nodes, quorum 2  …     …
```

| Component | Role |
|---|---|
| **Web UI** (3000) | Create requests, register resources, view and update both, pick locations on a map, follow everything on live maps, see service/shard health. Matching is automatic; nobody assigns by hand. Its server functions call the Request Service, so the browser never talks to the backend directly. |
| **Auth Service** (3008) | Accounts, sign-in, sessions and tokens (see *Accounts and access control*). Internal: only the web server calls it. |
| **Request Service** (3005) | REST API behind a bearer token: every route checks who the caller is and what they may do. Validates with Zod (locations, sizes, idempotency keys), stores via the coordinator, publishes match jobs to RabbitMQ. |
| **Matching Service** | Consumes match jobs, claims resources atomically, and periodically re-queues requests that are still `PENDING`. |
| **Coordinator** (3006) | Routes every key to `hash(key) mod 3`, replicates each write to the shard's three nodes and needs a majority (2 of 3) to acknowledge it, serializes changes per key, offers compare-and-set, tracks heartbeats and reconciles recovered nodes. Internal: bound to localhost in Compose, ClusterIP-only in Kubernetes. Three run (Compose and Kubernetes) and elect one leader with the Bully algorithm; the others are hot standbys. |
| **Storage nodes** | 3 shards × 3 nodes. Versioned key-value store with optional persistence: on disk (`DATA_DIR`) or in MongoDB (`MONGODB_URI`). |
| **RabbitMQ** | Durable queue `match.requests`, delayed retry queue `match.retry`, dead-letter queue `match.requests.dlq`. |

### Locations and matching

A location is stored as **coordinates** (`12.97, 77.59`; `12.97,77.59` and `(12.97, 77.59)` also work) or, through the API only, a **zone name** (`Zone A`). In the web forms people search for a place by name or click the map; the coordinates are kept for the distance maths and the readable name is kept next to them in an optional `place` field (display only). If a search finds nothing, a button lets the user type latitude and longitude instead.

- Coordinates match resources of the same type **within a distance set by severity**: `LOW` 50 km, `MEDIUM` 100 km, `HIGH` 150 km, `CRITICAL` 200 km (setting `MATCH_RADIUS_KM` uses one distance for all). The nearest resource is chosen first, and the distance is shown in the UI.
- A zone name matches only the same zone name (case-insensitive).
- A zone name never matches coordinates, and the other way round.

### How data is keyed

Requests are stored as `request:<uuid>`. Resources are stored as `resource:<type>:<uuid>`, and a resource id is `<type>-<uuid>` (for example `water-9f3a…`), so the type is part of the key and an id alone is enough to find it. Listing takes a key prefix and each storage node applies it itself, so the matcher asks for `resource:water:` and receives only water resources instead of every record on every shard. (The resource list in the UI asks for all types.) Data written with the older `resource:<uuid>` keys is not found by the new code: reset the volumes (`docker compose down -v`, or delete the namespace on Kubernetes) and after upgrading.

### Categories

What a request or resource is *for* (water, food, …) is data, not code. The five above are created on first start; the administrator adds more on the **Categories** page (the **+ Add category** button opens a side panel). `GET /categories` (any signed-in user), `POST /categories {label, description?}` and `DELETE /categories/:slug` (admin).

**Removing is a soft delete.** The category stays stored with `active: false`: nobody can choose it for a *new* request or resource (`400`, and it disappears from both forms), but every existing request and resource keeps it, so lists, the public feed filter, statistics and matching of work already open are unchanged. Adding the same name again restores it. A category's id (`slug`, e.g. `blood_bank`) is made from its name, never changes, and has no hyphen because a resource id is `<type>-<uuid>`.

### Maps, place names and the public feed

- **Free maps.** Leaflet with OpenStreetMap tiles: no API key, no account, no billing. Place search and the reverse lookup of a clicked point use OpenStreetMap's Nominatim, one request per click (its usage rule); only the typed text or the point is sent, nothing about the user. Offline the map stays blank but typing coordinates still works.
- **Where.** The location field of *New request* and *Register resource* (search a place, click the map, or use my location); the admin dashboard's **Live map**; and the **Public feed** map. **Requests are red, free resources green**; clicking a dot shows its category, severity, status and location.
- **Place names.** Tables show the place name and the full address on hover. The coordinates stay in the backend.
- **Public feed** (`/feed`, every signed-in role). *Waiting for a resource* by default: requests still `PENDING`. Filters: **Show** (requests / free resources), type, severity and status (including **All statuses**, `status=ALL`). It shows only the type, severity, status, a general area name (city or zone level, never the street, see `coarseArea` in `shared/src/feed.ts`), the approximate position (one decimal, about 10 km) and the time, never names, details or contacts. Free resources come from `GET /feed/resources` (type and approximate area only).
- **Demo data.** `node scripts/seed-demo.mjs` loads real places around Hyderabad and Sangareddy (hospitals, ambulances, water, food, shelter, transport) and requests in every state (`DEMO_PASSWORD` overrides the demo password).

### Deleting data

`DELETE /internal/data/:key` on the coordinator (internal, not exposed by the Request Service) removes a key with the same quorum rules as a write: `200` when a majority accepted it, `404` if the key does not exist or is already deleted, `503` if the shard has lost its quorum. A delete writes a **tombstone** one version above the current value instead of erasing the key. Otherwise a node that was down during the delete would bring the old value back when it recovers and is reconciled. Reads treat a tombstone as missing, listings skip it, and the key can be created again afterwards. Tombstones are never purged, which is fine for a demo but would need a cleanup job in production.

### Status rules

A request moves forward only: `PENDING → ASSIGNED` is done by the matcher (never by hand), then the provider **accepts** it (it stays `ASSIGNED`, with an acceptance time) and **only the administrator** moves it on to `IN_PROGRESS` and `COMPLETED`; any non-finished request can be `CANCELLED`. The administrator cannot start or finish a delivery the provider has not accepted (`409`), and a provider can accept or decline but never change a stage. `COMPLETED` and `CANCELLED` are final. The API answers `409` with the allowed next statuses for anything else, and the UI only offers valid choices.

If a resource that is serving a request is set to `AVAILABLE` or `UNAVAILABLE`, that request goes back to `PENDING` and is queued to be matched again, so a resource can never be assigned to two requests at once.

### How the hard parts work

- **A primary in every shard.** The three nodes of a shard elect a primary with the same Bully algorithm as the coordinators (the node listed last wins while it is alive). The coordinator sends each write to that primary, which stores it, forwards it to the two secondaries and confirms it once 2 of the 3 hold it. The primary owns a **term** claimed from a majority of the shard; secondaries refuse an older term, so a replaced primary cannot complete a write. A new primary copies the newest version of every key from the others before it accepts writes. Reads still ask a majority. While a shard is electing (a few seconds after its primary dies) writes to it answer `503`. Turned on by `SHARD_PEERS` on the storage nodes together with `SHARD_ELECTION=true` on the coordinators, as set in Compose and Kubernetes (`services/storage-node/src/replication.ts`).
- **No double assignment.** The coordinator versions every record. The matcher claims a resource with compare-and-set (`POST /internal/cas/:key`), so when requests race for one resource exactly one wins and the others move on. The claim stores the owning request id, so a matcher that crashes mid-assignment is completed (not leaked) by the next attempt.
- **Quorum replication.** Every shard has three nodes. A write goes to the shard's primary (below), which sends it to all live nodes, and is acknowledged only when 2 of 3 hold it. A read asks every live node, needs 2 of 3 to answer and returns the newest version, so it always sees the latest acknowledged write. One node down changes nothing for clients. Two down makes the shard refuse reads and writes (503) instead of answering from a single copy; nothing is lost, the data is on disk and the shard returns when a node does. A failed call or missing heartbeat marks a node `down`. A write is refused up front when fewer than 2 nodes are reachable, so it is not left behind on the one node that was.
- **Coordinator leader election (Bully algorithm).** Three coordinators run, each with a fixed priority (its position in `COORDINATOR_PEERS`); the highest one alive leads (`services/coordinator/src/bully.ts`). A coordinator that finds no leader sends `ELECTION` to every higher one; a higher one that is alive answers `OK` and runs its own election; one that hears no `OK` has won and announces `COORDINATOR` to all. The leader repeats that announcement every second, and a follower that hears nothing for 3.5 s starts a new election, so a crashed leader is replaced in about 3-4 seconds (measured locally: the first write after a SIGKILL of the leader succeeded after 3.4 s). A recovered higher coordinator "bullies" its way back. Only the leader serves `/internal/*`; followers answer `503` with `x-coordinator-role: follower`. The services and storage nodes are given every coordinator's URL (`COORDINATOR_URL` is a comma-separated list): the services try them in turn until they reach the leader, and the storage nodes heartbeat to all of them. A new leader starts with every storage node marked `syncing` and reconciles them, exactly like a restart. Election messages go over `/cluster/election` and `/cluster/coordinator`; `GET /cluster/status` and the coordinator's `/health` show who leads and the current epoch.
- **Fencing tokens (epochs).** Bully alone can leave two coordinators believing they lead for a moment (a leader that was frozen or cut off does not know it was replaced). So every leader owns an *epoch*, claimed from the storage nodes when it wins (`services/coordinator/src/fencing.ts`): a node accepts a proposed epoch only if it is higher than any it has accepted before, and the claim needs a majority of all nine nodes, so no two leaders ever get the same epoch. Every call from the coordinator to a storage node carries `x-epoch`; a node refuses an older epoch with `409` and adopts a newer one (it saves its epoch to disk or MongoDB first). The first time the new leader touches a node, the old leader is locked out of it, and since every write needs a majority of a shard, it cannot complete a write at all; when it is refused it steps down at once. Each request keeps the epoch it was admitted under, so a request cannot read under one leadership and write under the next. Tested with a frozen (`SIGSTOP`) leader: on waking it was refused by the storage nodes, stepped down, and won again only under a new epoch.
- **Safe retries (idempotency).** `POST /requests` and `POST /resources` accept an `Idempotency-Key` header (8-100 characters of letters, digits, `_`, `-`). The key decides the record's id and the record is created with a create-only write, so repeating a call with the same key never makes a second record: it returns the existing one with `200` and `idempotent-replay: true`. This covers a double click, a client that retries after a timeout, and a 503 whose write nevertheless reached some nodes. The UI sends a fresh key per submission, disables the button while sending, and reuses the key if it has to retry after an error. The same key with a different body is `409`.
- **Pagination.** `GET /requests` and `GET /resources` return `{ items, nextCursor, total }`. Use `?limit=` (1-200, default 50) and pass `nextCursor` back as `?cursor=`. Requests are newest first, resources are ordered by id, and `GET /resources?type=water` lists one type. Cursors name the last record seen, so rows added between pages are never skipped or repeated. The UI shows 25 per page and polls only the page on screen.
- **Input checks.** A location must be valid coordinates (`-90..90`, `-180..180`) or a zone name: starts with a letter, letters/digits/spaces and `. ' _ -`, at most 60 characters. `91, 10`, `123` or `!!!` are rejected with `400`. Optionally set `ZONES="Zone A,Zone B"` on the request service to accept only those zones (plus coordinates), which is the only way to refuse a plausible but unknown name like `asdf`. Bodies are capped at 100 KB (`413 request body too large (limit 100 KB)`); malformed JSON gets `400 malformed request body`.
- **Recovery without stale reads.** A node that comes back is `syncing`: it receives new writes but serves no reads until it has been reconciled with its peer. Reconciliation runs per key under that key's lock and the higher version wins in both directions, so an old copy can never overwrite a newer write.
- **Durability.** With `DATA_DIR` set (Compose volumes / Kubernetes PVCs) each node persists its data to a local file, so even losing both nodes of a shard at once loses nothing.
- **Optional MongoDB Atlas persistence.** Set `MONGODB_URI` (and optionally `MONGODB_DB`, default `emergency`) and every storage node saves its entries to MongoDB instead of a file, one collection per shard (`shard_0`, `shard_1`, `shard_2`), with each node's copy told apart by a `nodeId` field. MongoDB takes priority over `DATA_DIR` when both are set, and without `MONGODB_URI` nothing changes. The nodes' `/health` shows `backend: "mongodb"`. In Compose, put `MONGODB_URI=...` in a `.env` file (never commit it). On Kubernetes run `kubectl -n emergency create secret generic mongodb-credentials --from-literal=uri='mongodb+srv://...'` before deploying; the secret is optional. Allow your machine's or cluster's IP in the Atlas network access list.
- **Reliable messaging.** Publishes wait for broker confirms and reconnect after broker restarts. Failed jobs go to a delayed retry queue (5 attempts) then the dead-letter queue. If a publish fails, the request stays `PENDING` and the matcher's sweeper re-queues it, so nothing is stuck. Connecting and confirming are time-limited and heartbeats are on, so a broker outage never makes the API hang: it answers at once with `x-match-queued: false`. The sweeper only re-queues requests a free resource could actually serve, so unmatchable requests cost nothing.

## Accounts and access control

Three roles, enforced by the backend on every call (the UI hiding a button is only a convenience):

| Role | May |
|---|---|
| **ADMIN** | List every request and resource, read system health, list users, activate or suspend accounts, cancel any request and **run the delivery** (start it and mark it completed) once the provider has accepted. Add, delete and restore **categories** (page `/categories`). Cannot create requests or resources (those belong to requesters and providers), cannot assign a resource by hand, and cannot change a provider's resource. |
| **REQUESTER** | Create requests, list and read **their own** (`/requests/mine`), cancel their own. |
| **RESOURCE_PROVIDER** | Register resources, list and change **their own**, read a request only while their resource is assigned to it, accept or decline that assignment (the administrator runs the delivery from there). |

Ownership is checked as well as the role: a requester cannot read or cancel another requester's request, a provider cannot change another provider's resource, and a record that predates accounts (no owner) is admin-only. All rules live in one file, `shared/src/auth/policy.ts`; routes only call it.

- **Sign-up, email code and sign-in.** `POST /auth/register` (REQUESTER or RESOURCE_PROVIDER only; ADMIN is never self-service) takes name, role, email, **phone number** (international form, e.g. `+919876543210`) and password. It creates the account as `UNVERIFIED`, signs nobody in, and **emails a 6-digit code** through Brevo. `POST /auth/verify {email, code}` activates the account and signs the user in; `POST /auth/resend {email}` sends another code. `POST /auth/login` needs email and password, and refuses an unverified account. Then `POST /auth/refresh`, `POST /auth/logout`, `GET /auth/me`. Passwords are hashed with Argon2id (10-128 characters; the bootstrap admin from `.env` may use 6 or more). Admins also get `GET /admin/users`, `GET /admin/users/:id`, `POST /admin/users` (creates an already-verified account) and `PUT /admin/users/:id/status` (`ACTIVE` / `SUSPENDED`; suspending ends all of the user's sessions).
- **Forgot password.** `POST /auth/forgot {email}` emails a reset code and answers the same for every email. `POST /auth/reset {email, code, password}` sets the new password and ends all of the user's sessions. The web pages are `/signup`, `/login` and `/forgot-password`; the code is typed into a popup.
- **The code** is valid for 10 minutes and dies after 5 wrong tries; new codes are at least 20 seconds apart and at most 5 an hour; it can be used once. It is never stored, only an HMAC of it under `OTP_SECRET`, so reading the database does not reveal it. `/auth/resend` answers the same for every email, so it cannot be used to find out who is registered. If Brevo is down the account is still created and the user can ask again; the provider's error goes to the log, never to the user.
- **The phone number** is collected at sign-up and stored for contact. It is not asked for at sign-in and is not verified by SMS.
- **Enabling real email (Brevo).** Create a Brevo account, add and verify a sender address (Senders & IP), and create an API key (SMTP & API). Then put these in `.env` and `docker compose up -d auth-service`:
  ```
  EMAIL_PROVIDER=brevo
  BREVO_API_KEY=<your key>
  BREVO_SENDER_EMAIL=<the verified sender>
  BREVO_SENDER_NAME=Emergency Response      # optional
  ```
  Without them Compose runs with `EMAIL_PROVIDER=console`: **no email is sent**, and each code is printed in `docker compose logs auth-service` (the service logs a warning at start-up). On Kubernetes pass the same values when deploying: `BREVO_API_KEY=... BREVO_SENDER_EMAIL=... ./scripts/deploy-k8s.sh`. The key lives only in the environment or the `auth-secrets` Secret, never in git, and the service refuses to start with `EMAIL_PROVIDER=brevo` and no key. The emailed address is sent to Brevo, which is the point of the feature; nothing else about the user is.
- **Tokens.** The access token is a JWT that lives 10 minutes, signed with Ed25519 (EdDSA); issuer, audience, expiry and algorithm are all verified. Only the auth service holds the private key: the request service has the public key and can verify tokens but never issue one. A token also stops working when its session is revoked (logout, suspension, detected theft), within 5 seconds.
- **Refresh tokens** rotate on every use and only a hash is stored (in the same quorum store: `session:<user>:<id>`). Using an old refresh token again revokes the whole session, because it means the token leaked. Two refreshes racing each other (within 10 s) are told to retry instead. Sessions end after 7 days without use, and at most 30 days after sign-in.
- **In the browser** nothing is stored in LocalStorage or IndexedDB, and script on the page can never read a token. The web server signs the user in and keeps the tokens in `HttpOnly`, `Secure` cookies (access: `SameSite=Lax`; refresh: `SameSite=Strict`), calls the backend on the user's behalf and renews an expired access token itself. TanStack Start also rejects cross-site server-function calls. Set `COOKIE_SECURE=false` only for plain-http development.
- **Brute force.** After 3 wrong passwords, each within a minute of the last, an account is locked for 1 minute (kept in the store, so it holds across replicas, and unknown emails are counted the same way, so it never reveals which accounts exist); a wrong password and an unknown email give the same answer in the same time. There is also a per-address limit (60 requests a minute) on the sign-in endpoints; set `TRUST_PROXY` to the number of proxies in front so it sees the real address.
- **Idempotency keys belong to their owner:** the record id is derived from the key *and* the user, so one user can never address (or probe for) another user's record by reusing their key.
- **Secrets.** Nothing is in git. Generate them once: `node scripts/gen-auth-secrets.mjs >> .env` (Compose reads `.env`); `scripts/deploy-k8s.sh` creates the Kubernetes Secret `auth-secrets` the first time. They hold the signing key pair, the key for the code hashes (`OTP_SECRET`) and the first administrator's email, phone (a placeholder: change `ADMIN_PHONE`) and random password, which the auth service creates once at start-up and never overwrites. The services refuse to start without their key.

## Run with Docker Compose

```bash
npm install
node scripts/gen-auth-secrets.mjs >> .env   # once: signing keys and the first admin (printed to .env, never committed)
docker compose up --build          # set WEB_PORT=3100 if port 3000 is taken
```

Open http://localhost:3000 and sign in as the admin (`ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env`), or create a requester or provider account. Or use the API, which needs a token:

```bash
AUTH=localhost:3008
curl -X POST $AUTH/auth/register -H 'content-type: application/json' -d '{"email":"pat@example.org","password":"a long password","name":"Pat","role":"RESOURCE_PROVIDER"}'
TOKEN=$(curl -s -X POST $AUTH/auth/login -H 'content-type: application/json' -d '{"email":"pat@example.org","password":"a long password"}' | jq -r .accessToken)
curl -X POST localhost:3005/resources -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' -d '{"type":"water","location":"Zone A"}'
# a requester account creates requests the same way (POST /requests); the admin reads everything:
curl localhost:3005/requests -H "authorization: Bearer $ADMIN_TOKEN"   # list all (admin)
curl localhost:3005/system   -H "authorization: Bearer $ADMIN_TOKEN"   # health of request service, RabbitMQ, coordinators and every storage node (admin)
```

Compose runs three coordinators, published on `127.0.0.1:3006`, `3016` and `3026` (coordinator-1, -2, -3). `curl localhost:3026/cluster/status` shows who leads; `docker compose stop coordinator-3` kills the leader and coordinator-2 takes over within a few seconds; `docker compose start coordinator-3` and it bullies its way back with a new epoch. For debugging, Compose also publishes the Matching Service on `127.0.0.1:3007` and the storage nodes on `127.0.0.1:4001-4009` (s0-a, s0-b, s0-c, s1-a, … s2-c). They are bound to localhost because the storage nodes have no authentication.

API (all but `/health` need `Authorization: Bearer <token>`): `POST /requests` (requester), `GET /requests` (admin: all), `GET /requests/mine` (requester), `GET /requests/:id`, `PUT /requests/:id/status`, `POST /resources` (provider), `GET /resources` (admin: all, provider: own), `PUT /resources/:id/status`, `POST /assignments/:requestId/accept` and `/reject` (the provider whose resource was matched), `POST /match/:requestId` (owner or admin), `GET /health` (public), `GET /system` (admin).

A request now also carries `severity` (`CRITICAL`/`HIGH`/`MEDIUM`/`LOW`, default `MEDIUM`), `quantity` (default 1) and optional `peopleAffected`; a resource has a `capacity`. Matching uses them: see **Web app** below. When a provider **declines** an assignment, the request goes back to `PENDING`, that resource is not offered for it again for 24 hours (the time of the decline is stored in `declinedAt`; set `DECLINE_RETRY_HOURS` on the matching service to change it), and another is looked for. After that the sweeper offers it again.

**Only the matcher assigns resources:** there is no way for an administrator (or anyone else) to pick a resource for a request by hand. `GET /feed` (any signed-in user: requests still waiting for a resource, `PENDING`, by default, or any other `status` on request; type, severity, status, approximate area and time only; filters `type`, `severity`, `status`), `GET /assignments/mine` (provider) and `GET /stats` (everything for an admin, otherwise the caller's own) serve the dashboards.

## Web app

- **Emails.** A provider is emailed when a request is assigned to them, the requester when it is accepted (`APP_URL` sets the link; `@example`-style addresses are skipped).
- **Live system** (`/system`, admin): the leader coordinator, every storage node, records per shard and the RabbitMQ queues, refreshed every 1.5 s (`GET /cluster`). Stop a container and watch it recover.
- **Priority.** Waiting requests are served by severity plus waiting time (one point a minute; each severity level is worth an hour).
- **Capacity.** A resource is shared until its units run out. If none can cover a request, it takes what the fullest one has free and the rest waits as a separate request (cancel each part separately). Completed, cancelled and declined requests give their units back.
- **Contacts.** While a request is `ASSIGNED` or `IN_PROGRESS`, the requester and the provider see each other's name, phone and email.

- **Dashboards.** `/requester` (follow and cancel requests; new ones are made on `/new-request`), `/provider` (manage resources; assignments are accepted or declined on `/assignments`; the administrator runs the delivery on `/all-requests`, titled *Requests & deliveries*, new resources registered on `/new-resource`), `/admin` (health and statistics), `/all-requests`, `/all-resources`, `/users` (suspend or reactivate), `/categories` (add, delete, restore and permanently erase unused categories) and `/feed` (the public feed with a map) for everyone. Every page has a full-screen icon in the top bar. `/` sends each role to its own page.
- **Offline.** A change is first saved in IndexedDB, then sent to the web server's `POST /api/sync`. Without a connection it waits there and is sent when the app is open and the network is back (in order, with an idempotency key, so nothing is created twice). A refused change is shown until dismissed. A service worker keeps the pages and files, and the last loaded lists are kept in IndexedDB. Signing out erases all of it.
- Service workers need `localhost` or HTTPS, so on a LAN address the app works but not offline. Sending happens only while the app is open (no Background Sync).

### Simulate shard failure and recovery

```bash
docker kill $(docker compose ps -q storage-s0-a)   # the other two nodes keep serving reads and writes
curl localhost:3005/system -H "authorization: Bearer $ADMIN_TOKEN" | jq '.coordinator.shards'
docker compose start storage-s0-a                 # it reconciles with its peers, then rejoins
# Note: `docker kill` counts as a manual stop, so Docker will NOT restart it for you. A real crash is restarted automatically.
docker compose logs coordinator | tail          # "reconciled ... node ... is up"
```

## Kubernetes (minikube)

```bash
./scripts/deploy-k8s.sh              # start minikube, build images into it, deploy, wait until ready
minikube service web -n emergency    # open the UI
```

Storage is three StatefulSets (one per shard, three pods each, each with a volume). RabbitMQ is a StatefulSet with a volume. The Request Service, Matching Service and Web are Deployments and scale with `kubectl scale`. The coordinator is a StatefulSet of three pods (stable names `coordinator-0..2` through the headless Service `coordinator-peers`) that elect a leader with the Bully algorithm; it needs no access to the Kubernetes API. Non-secret settings live in a ConfigMap. The RabbitMQ credentials are a Secret that `scripts/deploy-k8s.sh` creates with a random password the first time it runs (and keeps afterwards), so no password is stored in git. Storage nodes prefer different machines (soft anti-affinity) and PodDisruptionBudgets stop a node drain from taking more than one node of a shard (or one coordinator) down.

**Hardening and scaling.** Every container built here runs as the unprivileged `node` user (uid 1000) with all Linux capabilities dropped and privilege escalation off; Compose does the same (`cap_drop`, `no-new-privileges`) and RabbitMQ runs as uid 999. `k8s/80-network-policies.yaml` denies all ingress by default and opens only the real paths (the UI and API from outside; coordinator only from the services and storage nodes; storage only from the coordinator; RabbitMQ's AMQP port only from the two services, not its management port). NetworkPolicy needs a network plugin that enforces it, so `deploy-k8s.sh` starts minikube with Calico and warns if the cluster has none. `k8s/70-autoscaling.yaml` scales the request service (2-6), matching service (1-4) and web (1-4) on CPU through metrics-server, which the script enables.

Simulate failures:

```bash
kubectl -n emergency delete pod storage-s0-0 --force --grace-period=0   # shard failure, the other two nodes serve
kubectl -n emergency delete pod -l app=request-service                  # pod failure, Kubernetes recreates it
kubectl -n emergency scale deploy/request-service --replicas=4          # scaling
```

## Logging (ELK)

Filebeat reads the container logs, Logstash parses them, Elasticsearch stores them and Kibana shows them. The configuration is in `elk/`. The request and auth services log one JSON line per request (`service`, `method`, `path`, `status`, `durationMs`, `level`).

```bash
docker compose --profile elk up -d --build   # Compose; needs about 2.5 GB of extra memory
kubectl apply -k elk                         # Kubernetes (the deploy script and Ansible already do this)
```

The data view and a ready-made dashboard are imported automatically (Compose: the `kibana-setup` container; Ansible: the `elk` role). Open http://localhost:5601/app/dashboards#/view/emergency-overview (Kubernetes: `http://$(minikube -p emergency ip):30601/app/dashboards#/view/emergency-overview`). It shows request counts, 4xx/5xx errors, average latency, requests over time, status codes, traffic per service, the slowest endpoints and the top errors. Logstash adds a `route` field (the path with ids replaced by `:id`) so endpoints group together. *Discover* has a saved search "application logs"; try `status >= 400`.

The dashboard is generated by `node elk/kibana/build-dashboard.mjs` (writes `elk/kibana/dashboard.ndjson`).

## Deployment with Ansible

`ansible/deploy.yml` is split into roles (`minikube`, `secrets`, `app`, `elk`). Passwords and keys live in `ansible/group_vars/all/vault.yml`, encrypted with Ansible Vault. See [ansible/README.md](ansible/README.md).

## Tests

```bash
npm test                    # unit + integration (real storage servers, no mocks for the cluster tests)
npm run typecheck
RABBITMQ_URL=amqp://localhost:5672 npm test      # also runs the live-broker tests (needs RabbitMQ)
MODE=compose node scripts/e2e.mjs                # end-to-end against the running Compose stack
node scripts/e2e.mjs                             # end-to-end against minikube (includes scaling)
```

See `docs/DEMO.md` for the demonstration script.
