# The web application

## Design approach

The web application is built with TanStack Start (React, file-based routing and server functions). Every call to the backend goes through a server function that runs on the web server, not in the browser. The server holds the user's tokens in `HttpOnly` cookies, attaches them to the call and renews them when they expire, so page scripts never see a token. The screens poll the backend every few seconds with TanStack Query, so a status change made by one person appears on everyone else's screen without a reload.

The interface adapts to the signed-in role. Each role sees only its own menu, and the server enforces the same limits independently, so hiding a button is a convenience and never the protection.

| Role | Menu |
|---|---|
| Requester | Dashboard, New request, Public feed |
| Provider | Dashboard, My assignments, Register resource, Public feed |
| Administrator | Dashboard, Requests & deliveries, Resources, Categories, Users, Live system, Public feed |

A full-screen button (an icon, beside *Sign out*) is part of the shared top bar, so it works on every page and makes the whole window, not just the content, fill the screen.

## Sign in and sign up

![Sign in page](screens/01-login.png)

New users register as a requester or a provider; the administrator account comes from configuration. After the form, a dialog asks for the six-digit code that was emailed, and only then can the user sign in. A forgotten password is reset through the same emailed-code mechanism.

![Sign up page](screens/02-signup.png)

## Requester screens

The requester's dashboard shows their requests with status, the resource that is helping and, once the provider has accepted, the provider's contact details.

![Requester dashboard](screens/03-requester-dashboard.png)

### Creating a request, with a free map

The *New request* form takes a category (taken from the live list the administrator manages), severity, quantity, number of people affected and details. The location is chosen on a map. The user can search by name (the screenshot searches for "Sangareddy"), click anywhere on the map, or use the device's position. The chosen point is turned back into a readable place name, which is saved with the coordinates so tables show "Sangareddy Old Bus Stand, Old National Highway 161" instead of two numbers. If the search service cannot be reached, a button offers manual entry of latitude and longitude. Submitting without a location is blocked.

![New request with the location map](screens/04-new-request-map.png)

## Provider screens

The provider's dashboard lists their resources and the capacity still free. *Register resource* uses the same map picker. *My assignments* shows each request assigned to one of their resources, how far away it is, the requester's contact details and two buttons: **Accept** and **Decline**.

![Provider dashboard](screens/05-provider-dashboard.png)

![Provider assignments](screens/06b-provider-assignments-kiran.png)

![Register a resource](screens/07-register-resource.png)

## Administrator screens

### Dashboard and live map

The dashboard begins with the health of each part (request service, RabbitMQ, the coordinator and the nodes of each shard), then the statistics: total requests, those waiting, those being helped and the free resources. Bar charts break requests down by status and by category, and resources by status. The live map shows requests (red) and free resources (green); clicking a dot reveals its category, status and place. The map refreshes every few seconds without closing an open popup.

![Administrator dashboard and live map](screens/08-admin-dashboard.png)

### Running deliveries

The administrator does not assign anything by hand. After the matcher has assigned a request and the provider has accepted, the administrator moves it to *In progress* and *Completed* from this table, or cancels it. Buttons that are not allowed in the current state are not shown.

![Requests and deliveries](screens/09-admin-requests.png)

![All resources](screens/10-admin-resources.png)

### Categories

Categories are data, not code. The administrator adds a category with a label, and it appears at once in the requester's and provider's forms. Removing one hides it from the forms but changes no existing request or resource, so history stays complete; it can be restored later, or erased permanently when nothing has ever used it.

![Category management](screens/11-categories.png)

![Adding a category](screens/12-add-category-panel.png)

### Users

The administrator sees every account with role, phone number and status, a count of users by role, and can suspend or reactivate accounts. Suspending ends the user's sessions immediately.

![User management](screens/13-users.png)

### Live system

This page shows the coordinator that currently leads and its epoch, every storage node with its state, term and persistence mode, and the depth of each RabbitMQ queue. It is the quickest way to see a failure drill working.

![Live system page](screens/14-live-system.png)

### Public feed

The feed shows where help is needed and where it is on offer, in anonymised form. A filter chooses requests, resources or both, a category, and a status (waiting by default, or all).

![Public feed, waiting requests](screens/15-public-feed.png)

![Public feed, all statuses](screens/16-public-feed-all.png)

## Working offline

A change made without a connection is first saved in IndexedDB on the device and then sent to `POST /api/sync` on the web server. If there is no network it waits and is sent, in order, when the connection returns and the app is open. Each queued create carries an idempotency key, so a retry can never create a duplicate. A change the server refuses for good is kept on screen until the user dismisses it. A service worker keeps the pages and files, and the last loaded lists are kept so they can be read offline. Signing out erases all of it. Service workers need HTTPS or `localhost`, and sending happens only while the app is open.

## Maps and privacy

Maps use Leaflet with OpenStreetMap tiles, which need no key, no account and no billing. Place search and the reverse lookup of a clicked point use OpenStreetMap's Nominatim service from the browser, one request per action, as its usage policy asks. Only the typed text or the clicked point is sent, nothing about the user. Offline, the map is blank but typing coordinates still works.

# Testing and quality

## Strategy

| Level | What it covers | Tools |
|---|---|---|
| Unit | Pure logic: hashing, geography, priority, capacity, transitions, categories, the sync queue | Vitest |
| Integration | The HTTP APIs of each service, with supertest against an in-memory or real store | Vitest, supertest |
| Cluster | Real coordinators and storage nodes started in the test: sharding, quorum, failure, recovery, elections, fencing | Vitest with real servers |
| Messaging | Retry, dead-letter and reconnect behaviour against a real broker | Vitest (skipped when no broker is available) |
| End to end | A scripted scenario through the whole running stack | `scripts/e2e.mjs` |
| Static | Type checking of all services and the web app | `tsc --noEmit` |

The current result of `npm test` is **26 test files, 341 tests passed and 6 skipped**. The six skipped tests need a live RabbitMQ and run in the Jenkins pipeline, which starts a throwaway broker for them. Type checking of every package passes.

## What the tests prove

| Suite | Tests | Examples of what it checks |
|---|---|---|
| Auth service | 49 | Registration, code expiry and wrong-try limits, token rotation, reuse detection, suspension, rate limits |
| Request service: API | 39 | Validation, pagination, idempotent creation, privacy of the feed |
| Request service: life cycle | 38 | Every allowed and refused transition, acceptance gate, decline and re-queue |
| Request service: access control | 24 | Every role against every action, ownership rules |
| Request service: categories | 10 | Add, soft delete, restore, erase, retired category refused for new records yet still shown in history |
| Matching worker | 31 | Nearest first, radius by severity, capacity sharing, splitting, priority order, half-finished claims, 24-hour decline expiry |
| Coordinator cluster | 28 | Sharding, quorum reads and writes, a node down, recovery, tombstones, listing across shards |
| Coordinator: election | 9 + 9 + 4 | Bully election, per-shard primary election with terms, fencing of a stale leader |
| Storage node | 11 | Versioning, compare-and-set, epochs |
| Shared library | 14 + 17 + others | Matching, geography, hashing, keys, store behaviour, transitions |
| Race conditions | 2 | Many simultaneous claims on one resource: exactly one wins |
| Web | 7 | The offline sync queue |

A few of these deserve a closer look. The **race test** fires many claims at one resource at the same time and asserts that the number of winners equals the number of free units and no more. The **fencing tests** start a deposed coordinator and assert that the storage nodes refuse it. The **recovery tests** stop a node, write, restart it and assert that it converges to the newest versions, including tombstones. The **privacy test** inspects the public feed and fails if a street, postcode or exact coordinate appears.

## Failure drills

These were also carried out by hand on the running system and are repeatable from the demo script.

| Drill | Expected and observed behaviour |
|---|---|
| Stop one storage node | Everything keeps working; the node shows as down on *Live system*; on restart it syncs and returns to up |
| Stop two nodes of one shard | That shard returns `503`; no data is lost; it recovers when a node returns |
| Stop the primary of a shard | A new primary is elected in a few seconds, then writes resume |
| Stop the leader coordinator | Another is elected in about 3.5 seconds; the first write afterwards succeeds |
| Freeze the leader (`SIGSTOP`), then continue it | The old leader is refused by the nodes, steps down and only leads again under a new epoch |
| Stop RabbitMQ | Requests are still accepted as `PENDING`; the sweeper queues them when the broker returns |
| Stop the matcher | Jobs wait in the queue and are processed on restart |
| Redeliver or duplicate a job | The second run is skipped, nothing is double-assigned |
| Two clients claim the last unit | Exactly one succeeds |
