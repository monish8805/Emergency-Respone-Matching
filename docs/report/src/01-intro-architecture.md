# Introduction

Emergency Response Matching is a distributed, microservices-based platform that connects people who urgently need help (water, food, medicine, an ambulance, a hospital bed, shelter, transport) with the providers who can supply it. A requester describes what is needed and where. A provider registers what they can offer and where it is. The system then decides, automatically and fairly, which resource should serve which request, and an administrator follows each delivery through to completion.

When a flood, fire or accident happens, the real problem is rarely a lack of resources. It is that the right resource and the right person do not find each other quickly enough, that two helpers are sent to the same place while another place is forgotten, and that nobody has one reliable picture of who needs what. This project addresses that coordination problem. It is also a deliberate exercise in building the kind of system that must **stay up when parts of it fail**: an emergency tool that goes down during an emergency has failed at its only job.

The repository is available at <https://github.com/monish8805/Emergency-Respone-Matching>, and the container images built from it are published on Docker Hub under <https://hub.docker.com/u/revanth668hehe>.

## Domain

The system belongs to the **healthcare and emergency-response** domain. The categories it matches are ambulances, hospital beds, medicines, food, water, shelter and transport, and the scenario is the one disaster-response teams face: limited resources, urgent requests, no room for downtime. The application is therefore not a generic web app, and its engineering reflects that: data must survive node failures, a resource must never be promised twice, and updates must not interrupt users.

## Objectives

1. Let requesters, providers and an administrator work with one shared, consistent set of data, each seeing only what their role allows.
2. Match requests to resources automatically by category, distance, urgency and available quantity, without ever assigning one unit of a resource to two requests.
3. Store all data in a sharded, replicated store that we built ourselves, so that the loss of a node, or of the coordinator, does not stop the system or lose data.
4. Process matching asynchronously through a message broker, so the API stays fast and no request is lost if the matcher is briefly down.
5. Package, test, build, deploy and observe the system with a complete DevOps toolchain: Git and GitHub, Jenkins, Docker, Ansible, Kubernetes and the ELK stack.
6. Make deployments safe: updates must roll out without downtime and roll back automatically if the new version does not become healthy.

## What the system does

| Area | Capability |
|---|---|
| Requests | A requester raises a request with a category, severity, quantity, number of people affected, details and a location chosen on a map. |
| Resources | A provider registers a resource with a category, a capacity and a location, and can withdraw or offer it again. |
| Matching | A background matcher assigns the nearest suitable resource within a distance that depends on severity, serves the most urgent requests first, shares a resource between requests until its units run out, and splits a request that no single resource can cover. |
| Delivery | The provider accepts or declines an assignment. After acceptance only the administrator moves it to *in progress* and *completed*. |
| Categories | The administrator adds, deletes and restores categories; deleted categories vanish from the forms but all history stays. |
| Maps | A free OpenStreetMap map shows requests and resources; places are found by name, and the readable name is stored beside the coordinates. |
| Public feed | Everyone signed in sees where help is needed and where it is on offer, in a privacy-preserving form. |
| Accounts | Sign-up with an emailed code, sign-in with short-lived tokens, three roles enforced on every call, administrator tools to suspend accounts. |
| Operations | A live view of the coordinator, every storage node and the message queues, plus centralised logs and dashboards. |
| Offline use | Changes made without a connection are saved on the device and sent later without creating duplicates. |

## Technology stack

| Layer | Technology | Why it was chosen |
|---|---|---|
| Language | TypeScript on Node.js 22 | One language for every service and the web app, with types shared through a common library |
| Web services | Express | Small, well understood REST servers |
| Validation | Zod | Runtime checking of every input, with the result typed |
| Messaging | RabbitMQ 3.13 (`amqplib`) | Durable queues, acknowledgements, dead-lettering |
| Web application | TanStack Start, React, TanStack Query | Server functions keep tokens off the browser; query polling keeps the screens live |
| Maps | Leaflet with OpenStreetMap, Nominatim search | Free, with no key or billing account |
| Storage | Our own key-value store; file or MongoDB Atlas persistence | The goal was to implement sharding, replication and recovery ourselves |
| Authentication | Argon2id, JWT (EdDSA), HttpOnly cookies, Brevo email | Modern, standard choices |
| Tests | Vitest, Supertest, an end-to-end script | Unit, integration and whole-system checks |
| Containers | Docker, Docker Compose | Repeatable packaging and a one-command local environment |
| CI/CD | Git, GitHub, Jenkins, Trivy (image scan) | Automatic build, test and deploy on every change |
| Configuration | Ansible with Ansible Vault | Repeatable deployment with encrypted secrets |
| Orchestration | Kubernetes (minikube) | Self-healing, scaling, rolling updates |
| Observability | Filebeat, Logstash, Elasticsearch, Kibana | Centralised, searchable logs and dashboards |

## Team and contributions

> **To fill in before submission:** team members' names and roll numbers, and a short line on who worked on which part (for example storage layer, services, web application, DevOps).

# Requirements and design goals

## Actors and roles

The system has three kinds of users. The rules for what each may do live in a single file (`shared/src/auth/policy.ts`) that every route consults, so they cannot drift apart.

| Role | Purpose | Main abilities |
|---|---|---|
| **Requester** | A person who needs help | Create requests, follow and cancel their own requests, see who is helping them once a match is accepted |
| **Resource provider** | An organisation or volunteer offering supplies or services | Register and manage their own resources, accept or decline the requests matched to them |
| **Administrator** | The coordinator of operations | See everything, run each delivery after acceptance, manage categories and users, watch system health |

Ownership is checked as well as the role. A requester cannot read or cancel another requester's request. A provider cannot change another provider's resource. A record created before accounts existed belongs to nobody and is administrator-only. The administrator cannot create requests or resources, cannot assign a resource by hand, and cannot change a provider's resource: matching is automatic, and a resource belongs to its provider.

## Functional requirements

1. A requester can create a request with a category, a location, a severity, a quantity and free-text details.
2. A provider can register a resource with a category, a capacity and a location, and change its availability.
3. Requests and resources are stored durably and can be listed, read and updated through a REST API.
4. The system matches a pending request with an available resource of the same category and location, asynchronously.
5. A resource can serve several requests until its units are exhausted, and never more than it has.
6. Request status moves only along allowed transitions: `PENDING`, `ASSIGNED`, `IN_PROGRESS`, `COMPLETED`, `CANCELLED`.
7. The administrator can add and remove categories; removing one must not damage history.
8. Everyone signed in can see the public feed, and no one can see another person's private details through it.
9. Accounts need verification, passwords must be stored safely, and sessions can be revoked.

## Non-functional requirements

| Requirement | How the design meets it |
|---|---|
| **Availability** | Three replicas per shard (one may fail), three coordinators with automatic leader election, stateless services behind several replicas |
| **Consistency** | Quorum reads and writes (W + R > N), versioned records, compare-and-set for every claim |
| **No double assignment** | A resource is claimed with compare-and-set; two matchers can never take the same unit |
| **Durability** | Persistence to disk volumes or MongoDB Atlas; durable queues with publisher confirms |
| **Safe retries** | Idempotency keys on every create; at-least-once messaging with idempotent processing |
| **Security** | Role and ownership checks on every call, signed short-lived tokens, hashed passwords, non-root containers, network policies |
| **Observability** | Structured JSON logs, an ELK dashboard, a live system page, health and readiness endpoints |
| **Zero-downtime updates** | Rolling updates with `maxUnavailable: 0`, readiness probes, automatic rollback |
| **Maintainability** | One shared library, one policy file, 341 automated tests, typed contracts |

## Assumptions

The project runs on a single machine (Docker Compose, or a minikube cluster), so network partitions are simulated by stopping containers rather than occurring naturally. Locations are on Earth's surface, so distances use the great-circle formula. Accounts are verified by an emailed code, and the phone number is collected for contact only.

# System architecture

## Overview

The system is a set of small services that each do one job, joined by HTTP and by a message queue. A browser talks only to the web application. The web application's server side calls the backend on the user's behalf, so the browser never holds a token a script could steal.

```mermaid
%% caption: Overall architecture of the system
flowchart TB
  B[Browser] --> W[Web application<br/>TanStack Start :3000]
  W -->|REST + JWT| RS[Request Service :3005]
  W -->|sign-in, users| AS[Auth Service :3008]
  RS -->|publish match job| MQ[(RabbitMQ<br/>match.requests)]
  MQ -->|consume| MS[Matching Service :3007]
  RS --> C[Coordinator leader :3006]
  MS --> C
  AS --> C
  C --> S0[Shard 0<br/>3 nodes]
  C --> S1[Shard 1<br/>3 nodes]
  C --> S2[Shard 2<br/>3 nodes]
  C2[Coordinator 2] -.standby.- C
  C3[Coordinator 3] -.standby.- C
  S0 -.optional.-> M[(MongoDB Atlas)]
  S1 -.optional.-> M
  S2 -.optional.-> M
```

## Components

| Component | Responsibility |
|---|---|
| **Web application** | The user interface for all three roles; also the only public entry point. Its server functions call the services. |
| **Request Service** | The public REST API. Validates input, applies the access rules, stores records, publishes match jobs, serves the lists, statistics and the public feed. |
| **Matching Service** | Consumes match jobs, chooses and claims a resource, and runs a sweeper that re-queues requests that were missed. |
| **Auth Service** | Registration, email codes, sign-in, token refresh, password reset and account administration. |
| **Coordinator (three instances)** | The single entry to the storage layer. Routes each key to a shard, replicates writes, enforces the quorum, tracks node health, reconciles recovered nodes and runs leader election. |
| **Storage nodes (3 shards x 3 nodes)** | A versioned key-value store with persistence. Each shard elects its own primary. |
| **RabbitMQ** | The work queue between the Request Service and the Matching Service, with a retry queue and a dead-letter queue. |
| **Shared library** | Types, validation schemas, hashing, matching, geographic maths, the store client, the access policy, the RabbitMQ client. Every service imports it. |

## How a request travels through the system

```mermaid
%% caption: Creating and matching a request
sequenceDiagram
  actor R as Requester
  participant W as Web app
  participant RS as Request Service
  participant C as Coordinator
  participant Q as RabbitMQ
  participant M as Matching Service
  actor P as Provider
  actor A as Administrator
  R->>W: submit the form
  W->>RS: POST /requests (Idempotency-Key)
  RS->>C: create-only write, status PENDING
  C-->>RS: stored on 2 of 3 nodes
  RS->>Q: publish {requestId} (waits for confirm)
  RS-->>W: 201 Created
  Q->>M: deliver job
  M->>C: read request, list resources of that type
  M->>C: claim the best one (compare-and-set)
  M->>C: update request to ASSIGNED
  M->>Q: acknowledge
  P->>RS: accept the assignment
  A->>RS: IN_PROGRESS, then COMPLETED
```

The response to the requester returns as soon as the request is safely stored and queued. Matching happens afterwards, in the background, and the screen picks up the new status within a few seconds through polling.

## Key design decisions

**Microservices rather than one program.** Each part has a different job and a different failure mode. The API can keep accepting requests while the matcher is down, and the matcher can be scaled out when requests pile up. The price is that calls can fail and a change spanning two services is not one transaction. The design answers that with timeouts, retries, idempotency keys and compare-and-set.

**Asynchronous matching.** The user gets a fast answer. Bursts are absorbed by the queue. A matcher outage does not lose work, because the request is already stored as `PENDING` and the message stays in the queue.

**Our own storage layer.** The learning goal was to implement sharding, replication and recovery, not to hide them behind a database. The store exposes a small interface (`get`, `getWithVersion`, `put`, `cas`, `list`, `delete`) so that services never know where data lives, and tests can swap in an in-memory version.

**One shared library and one policy file.** Types, validation and access rules are written once. A change to what a request contains, or to who may cancel one, is made in one place and the compiler finds every use.

**Stateless services.** The Request, Matching, Auth and Web services keep nothing durable, so they scale by adding copies. Only storage and RabbitMQ hold state, and the coordinator keeps short-lived locks and node health in memory.

## Network ports

| Service | Port |
|---|---|
| Web application | 3000 |
| Request Service | 3005 |
| Coordinators (three, in Compose) | 3006, 3016, 3026 |
| Matching Service (health) | 3007 |
| Auth Service | 3008 |
| Storage nodes (nine) | 4000 inside the network; 4001 to 4009 on localhost in Compose for debugging |
| RabbitMQ | 5672 (AMQP), 15672 (management) |
| Kibana (optional) | 5601 |

## Repository layout

| Path | Contents |
|---|---|
| `services/` | `request-service`, `matching-service`, `auth-service`, `coordinator`, `storage-node` |
| `shared/` | The common library (`src`) and its tests |
| `web/` | The web application |
| `k8s/` | Twelve Kubernetes manifests |
| `ansible/` | The playbook, four roles and the encrypted vault |
| `elk/` | Logging configuration and the Kibana dashboard |
| `scripts/` | Image build, Kubernetes deploy, end-to-end test, demo data, zero-downtime check |
| `docs/` | Report, demo script, live-patching notes, viva notes |
| `Jenkinsfile`, `docker-compose.yml`, `.github/workflows/ci.yml` | Pipelines and the local environment |
