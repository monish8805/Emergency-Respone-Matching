# The Request Service

## Role

The Request Service is the public REST API and the owner of the request and resource life cycles. It validates every input, applies the access rules, writes through the coordinator, publishes match jobs and serves the lists, statistics and public feed that the screens need. It keeps no state of its own, so any number of copies can run behind one address; Kubernetes runs at least two.

## API summary

All calls except `GET /health` need an `Authorization: Bearer <token>` header. The full list is in Appendix A.

| Group | Endpoints |
|---|---|
| Requests | `POST /requests`, `GET /requests` (admin: all), `GET /requests/mine`, `GET /requests/:id`, `PUT /requests/:id/status` |
| Resources | `POST /resources`, `GET /resources`, `PUT /resources/:id/status` (the owning provider only) |
| Assignments | `GET /assignments/mine`, `POST /assignments/:requestId/accept`, `POST /assignments/:requestId/reject` |
| Categories | `GET /categories`, `POST /categories`, `DELETE /categories/:slug` (admin: add, soft delete, permanent erase) |
| Dashboards | `GET /stats`, `GET /feed`, `GET /feed/resources`, `GET /system`, `GET /cluster` |
| Operations | `POST /match/:requestId`, `GET /health` |

The API answers `201` for a creation (and `200` with an `idempotent-replay` header for a repeated one), `400` for invalid input, `403` for a forbidden action, `404` for a missing record, `409` for a conflict or invalid transition, `413` for a body over 100 KB and `503` when storage or the queue is unavailable.

## Validation

Every body is parsed with a Zod schema before anything else happens, so the rest of the code works with typed, checked data.

| Field | Rule |
|---|---|
| `type` (category) | A valid slug, and the category must exist and be active |
| `location` | Valid coordinates within range, or a zone name of letters, digits, spaces and a few punctuation marks, at most 60 characters |
| `place` | Optional readable name, at most 300 characters; display only |
| `severity` | One of `CRITICAL`, `HIGH`, `MEDIUM`, `LOW` (default `MEDIUM`) |
| `quantity`, `capacity` | Whole numbers from 1 to 100 000 |
| `peopleAffected` | Optional whole number |
| `details` | At most 2000 characters |

Values such as `91, 10` (an impossible latitude) or `!!!` are rejected with `400`. Malformed JSON gets `400 malformed request body`.

## Idempotency

A client that is unsure whether its request arrived, because of a timeout, a double click or a `503`, must be able to try again without creating a second record. Both create calls accept an `Idempotency-Key` header of 8 to 100 safe characters. The key, scoped to the caller, is hashed into the record's id and the record is created with a create-only write. Repeating the call returns the existing record with `200` and `idempotent-replay: true`. The same key with a different body is `409`, because that is a client mistake. The web application generates a fresh key for each submission, disables the button while sending and reuses the key when it has to retry.

## Pagination

The list endpoints return `{ items, nextCursor, total }`. Pages are chosen with `?limit=` (1 to 200, default 50) and `?cursor=`. A cursor names the last record seen rather than an offset, so rows added between page loads are never skipped or repeated, which offset-based paging cannot guarantee.

## The request life cycle

A request moves forward only. The allowed transitions are kept in one table (`shared/src/transitions.ts`) used by both the API and the user interface, so the screens only offer valid choices.

```mermaid
%% caption: Life cycle of a request
stateDiagram-v2
  [*] --> PENDING: created
  PENDING --> ASSIGNED: matcher (never by hand)
  ASSIGNED --> PENDING: provider declines, or resource withdrawn
  ASSIGNED --> IN_PROGRESS: administrator, after the provider accepts
  IN_PROGRESS --> COMPLETED: administrator
  ASSIGNED --> COMPLETED: administrator, after accept
  PENDING --> CANCELLED
  ASSIGNED --> CANCELLED
  IN_PROGRESS --> CANCELLED
  COMPLETED --> [*]
  CANCELLED --> [*]
```

Several rules sit on top of the table:

- **Only the matcher assigns.** There is no way for an administrator or anyone else to choose a resource for a request by hand. `PENDING` can only be cancelled.
- **Acceptance gates the delivery.** When the provider accepts, the request stays `ASSIGNED` and records an acceptance time. Only then may the administrator start it. Trying earlier returns `409`, "the provider has not accepted this request yet".
- **The provider never changes a stage.** A provider can accept or decline an assignment, nothing more.
- **Finished means finished.** `COMPLETED` and `CANCELLED` are final and release the resource's units.
- **No double assignment on withdrawal.** If a resource that is serving a request is set to `AVAILABLE` or `UNAVAILABLE`, that request goes back to `PENDING` and is queued again, so a resource can never be tied to two requests at once.
- Setting the status a request already has is a harmless no-op.

## Access control

The rules are in `shared/src/auth/policy.ts`. Routes call one function, `assertCan(action)`, which checks the role and, where it applies, ownership. Examples:

| Action | Who |
|---|---|
| Create a request | Requester |
| Read or cancel a request | Its owner, or the administrator |
| Read a request as a provider | Only while one of their resources is assigned to it |
| Register or change a resource | Provider; only their own |
| Set `IN_PROGRESS` or `COMPLETED` | Administrator, after acceptance |
| Add or delete categories | Administrator |
| Read the public feed | Any signed-in user |

Because the rules live in one file with their own tests (24 in the access-control suite), a change to who may do what is one edit and one test, not a search through routes.

## Statistics and the public feed

`GET /stats` returns counts of requests by status and category and resources by status and category. An administrator sees everything; others see their own.

`GET /feed` is the **public view** of everybody's requests. It is built field by field rather than by removing fields from a request, so anything added to a request later stays private until it is deliberately added to the feed. It shows only the category, severity, status, a general area name, an approximate position rounded to one decimal place (about ten kilometres) and the time. It never shows names, details, contacts, the street or exact coordinates. The general area name is derived from the stored place name by keeping only its last three parts without the postcode and country, so a place such as "Uppal, Ward 7 Chilka Nagar, Greater Hyderabad Municipal Corporation East Zone, Hyderabad, Telangana, 500039, India" becomes "Greater Hyderabad Municipal Corporation East Zone, Hyderabad, Telangana". A test asserts that the street, postcode and exact coordinates never appear in the response. By default the feed lists requests still waiting for a resource; `status=ALL` or any single status can be requested. `GET /feed/resources` offers the free resources in the same anonymised form.

# The Matching Service

## Role

The Matching Service turns a pending request into an assignment. It consumes jobs from RabbitMQ, decides which resource should serve each request, claims that resource safely and updates both records. It also runs a sweeper that rescues requests the queue missed. The service is stateless and can run as several copies; correctness never depends on there being only one.

## When is a resource a candidate

A resource is considered for a request when all of these hold:

1. The resource is available and not withdrawn by its provider.
2. Its category equals the request's category.
3. It has enough free units for the quantity requested.
4. This provider has not recently declined it for this request (see below).
5. Its location fits the request's location.

| Locations | Rule |
|---|---|
| Both are coordinates | Within a distance that depends on severity; nearest first |
| Both are zone names | The same name, ignoring case and outer spaces |
| One of each | Never a match |

The distance is the great-circle distance by the haversine formula on a sphere of radius 6371 km. It is straight-line distance, not road distance. The search radius grows with urgency, so more severe requests look further for help.

| Severity | Radius |
|---|---|
| Low | 50 km |
| Medium | 100 km |
| High | 150 km |
| Critical | 200 km |

An operator can set one radius for every request with `MATCH_RADIUS_KM`. Candidates are sorted by distance, with the resource id as a tie-breaker so the order is deterministic.

## Who is served first

Requests waiting for the same category are served in order of priority, which combines urgency and waiting time:

```
priority = severity points + minutes waited
severity points:  critical 180, high 120, medium 60, low 0
```

Each severity level is therefore worth an hour of waiting. A critical request goes ahead of an older medium one, but an old low request eventually overtakes a new critical one, so nobody waits forever. When the matcher receives a job it first tries to match every waiting request of that category that ranks higher, so a new or minor request can never take what a more urgent one is waiting for.

## Shared capacity

A resource has a number of units (`capacity`): for example 60 beds, 500 litres of water or two ambulances. Each request it serves holds some of them, a **claim**, until it is completed, cancelled or declined. Claims are recorded on the resource itself, free units are capacity minus claims, and the resource's status follows from them: `AVAILABLE` while units are free, `ASSIGNED` when none are, and `UNAVAILABLE` only when the provider withdraws it.

If no single resource has enough units for a request, the matcher takes what the fullest suitable resource has free. The request is reduced to what it received and the rest is recorded on it as a remainder. A new `PENDING` request for the remainder is created, noted in the same write that grants the units so that it cannot be lost if the service stops in between. Each part then has its own resource, provider and life cycle. The sweeper completes any remainder that was noted but never created.

## Claiming safely

```mermaid
%% caption: Matching one request
flowchart TD
  A[Receive job: request id] --> B{Request still PENDING?}
  B -- no --> Z[Skip: duplicate or finished]
  B -- yes --> C[Serve higher-priority waiting requests of this category first]
  C --> D[List resources of this category]
  D --> E{A half-finished claim<br/>for this request exists?}
  E -- yes, not declined --> H[Finish that assignment]
  E -- no --> F[Rank candidates: type, units, distance, declines]
  F --> G{Any candidate?}
  G -- no --> N[No match: acknowledge, stay PENDING]
  G -- yes --> I[Claim units on the best with compare-and-set]
  I --> J{Claim won?}
  J -- no, resource changed --> D
  J -- yes --> H
  H --> K[Update request: ASSIGNED, resource, distance]
  K --> L[Email the provider]
```

Claiming the resource and updating the request are two separate compare-and-set writes, not one transaction. The design makes that safe in both directions:

- The claim stores the **id of the request that owns it**. If the matcher dies after claiming but before updating the request, the next attempt finds the claim and completes the assignment rather than leaking the units.
- If a provider declined a resource but the units were not yet released, the matcher releases them and tries again.
- A claim that loses the race fails with a conflict; the matcher re-reads the resource, which may still have units left, and tries again, up to ten times.

The outcome of a job is `assigned`, `no-match` or `skipped`. A `no-match` request simply stays pending; a job for a request that is no longer pending is skipped, which is what makes a duplicate delivery harmless.

## Accepting and declining

When a request is assigned, the provider is emailed and sees it under *My assignments*. The provider can **accept**, which records the acceptance time and shares the requester's and provider's contact details with each other, or **decline**.

Declining returns the request to `PENDING`, releases the resource's units and records the decline together with the time it happened. The matcher will not offer that same resource to that same request again for **24 hours**, which stops an unwanted match from looping. After that time the decline no longer counts, and the sweeper offers the resource again if it is free. The period can be changed with `DECLINE_RETRY_HOURS`, for instance for a short demonstration. A decline recorded before the time was kept counts from the day the request was made.

## The sweeper

The queue is the fast path, but a safety net is needed for jobs that were never published (the broker was down when the request was created) or were lost. Every 15 seconds the sweeper looks for requests that have been `PENDING` for at least 10 seconds and re-queues those a free resource could actually serve now, or that have a half-finished claim. It deliberately skips requests nobody can serve, so unmatchable requests cost nothing instead of being re-processed on every sweep. It also releases claims that belong to finished requests and completes remainders that were never created. Duplicate jobs are harmless because matching is idempotent.

# Reliable messaging with RabbitMQ

## Why a queue

Between the Request Service and the Matching Service sits a RabbitMQ queue. It decouples the two, so a slow or failed matcher does not slow or break request creation. It buffers bursts and lets several matchers share the work. And it keeps jobs safe across restarts.

## Topology

| Queue | Purpose |
|---|---|
| `match.requests` | Durable work queue |
| `match.retry` | Failed jobs wait here for 5 seconds, then dead-letter back to `match.requests` |
| `match.requests.dlq` | Jobs that failed five times, or could not be parsed; kept for inspection |

```mermaid
%% caption: Message flow with retry and dead-letter queues
flowchart LR
  P[Request Service] -->|publish, wait for confirm| Q[(match.requests)]
  Q --> W[Matching worker]
  W -- success --> A((ack))
  W -- error, attempt below 5 --> R[(match.retry<br/>5 s delay)]
  R -->|dead-letter back| Q
  W -- fifth failure or unparsable --> D[(match.requests.dlq)]
```

The default exchange is used: a direct exchange whose routing key is the queue name. The message carries only the request id. The consumer always reads the latest state from storage, so it never acts on an old copy of the request.

## Delivery guarantees

| Mechanism | What it protects against |
|---|---|
| Durable queues and persistent messages | Loss on a broker restart |
| Publisher confirms | Believing a message was queued when the broker never accepted it |
| Manual acknowledgements | A consumer that crashes mid-job: the unacknowledged message is delivered again |
| `prefetch(1)` | One matcher hoarding work; the load spreads fairly |
| 10-second AMQP heartbeats | A silently dead connection that would otherwise never be noticed |
| Retry queue and dead-letter queue | A poisonous message that would loop forever |
| The sweeper | A job that was never published at all |

The guarantee is **at-least-once**: a message can be delivered more than once, so processing must tolerate duplicates. It does, because matching only acts on requests that are still `PENDING` and every claim is compare-and-set. If the broker is down when a request is created, the request is stored as `PENDING`, the API answers `201` with `x-match-queued: false`, publishing is time-limited so the API never hangs, and the sweeper queues it later.

# Authentication, accounts and security

## The Auth Service

A separate service owns identity. It is the only component that holds the signing key for tokens, so a compromise of any other service cannot mint a valid login.

| Capability | Endpoint |
|---|---|
| Sign up (requester or provider only) | `POST /auth/register` |
| Verify the emailed code | `POST /auth/verify`, `POST /auth/resend` |
| Sign in, refresh, sign out, who am I | `POST /auth/login`, `/auth/refresh`, `/auth/logout`, `GET /auth/me` |
| Forgot and reset password | `POST /auth/forgot`, `/auth/reset` |
| Administrator tools | `GET /admin/users`, `POST /admin/users`, `PUT /admin/users/:id/status` |

An administrator account is never self-service. The first one is created from configuration at start, and further users can be added by an administrator.

## Registration and the email code

Sign-up creates the account as `UNVERIFIED`, signs nobody in and emails a six-digit code through Brevo. The code is valid for 10 minutes, dies after five wrong tries, can be used once, and new codes are at least 20 seconds apart and at most five an hour. It is never stored: only an HMAC of it under a secret key, so reading the database does not reveal a code. The resend and forgot-password endpoints answer identically whether or not an email is registered, so they cannot be used to find out who has an account. If the email provider is down the account is still created and the user can ask again; the provider's error goes to the log, never to the user. Without email credentials the service runs in console mode and prints codes to its log, which is how local demos work.

## Passwords and tokens

- **Passwords** are hashed with Argon2id, a memory-hard algorithm designed to resist guessing at scale. They must be 10 to 128 characters.
- **Access tokens** are JWTs valid for 10 minutes, signed with Ed25519 (EdDSA). Issuer, audience, expiry and algorithm are all verified. Only the Auth Service holds the private key; the Request Service has the public key, so it can verify tokens but never issue one. A token also stops working within five seconds of its session being revoked.
- **Refresh tokens** rotate on every use and only a hash is stored. Using an old refresh token again is treated as theft and revokes the whole session. Two refreshes racing each other within ten seconds are told to retry instead of being mistaken for theft. Sessions end after seven days without use, and at most 30 days after sign-in.
- **Suspending an account** ends all of that user's sessions at once.

## Keeping tokens out of reach of scripts

Nothing is stored in LocalStorage or IndexedDB. The web server signs the user in and keeps the tokens in `HttpOnly`, `Secure` cookies (the access token `SameSite=Lax`, the refresh token `SameSite=Strict`), calls the backend on the user's behalf and renews an expired access token itself. Script running on a page can therefore never read a token. TanStack Start also rejects cross-site calls to server functions.

## Defence in depth

| Layer | Measure |
|---|---|
| Input | Schema validation of every body; 100 KB body limit |
| Access | Role and ownership checked in one policy file; the UI hiding a button is only a convenience |
| Abuse | Rate limits on sign-in and code requests, stored in the same quorum store |
| Containers | Run as the unprivileged `node` user; no privilege escalation; all Linux capabilities dropped; runtime-default seccomp profile |
| Network | Kubernetes `NetworkPolicy` objects deny all ingress by default and allow only the required paths |
| Secrets | Never in Git: `.env` is ignored, Kubernetes Secrets hold keys, Ansible Vault encrypts deployment passwords |
| Dependencies | `npm audit` runs on every Jenkins build |
| Privacy | The public feed exposes only anonymised, rounded information; place lookups send only the typed text |
