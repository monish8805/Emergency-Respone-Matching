# The DevOps pipeline

## Overview

The project is delivered through an automated chain. A developer pushes to GitHub, Jenkins notices the change, installs, type-checks and tests the code, audits its dependencies, builds Docker images, pushes them to Docker Hub and asks Ansible to deploy them to Kubernetes. Filebeat, Logstash, Elasticsearch and Kibana then collect and display the logs of what is running.

```mermaid
%% caption: From a commit to a running system
flowchart LR
  D[Developer] -->|push / pull request| G[GitHub]
  G -->|poll every minute| J[Jenkins]
  J --> T[Install, typecheck, test, audit]
  T --> B[Build 6 Docker images]
  B --> H[(Docker Hub)]
  J -->|ansible-playbook + Vault| A[Ansible]
  A -->|kubectl apply| K[Kubernetes<br/>minikube]
  H -->|pull images| K
  K --> L[Filebeat] --> LS[Logstash] --> ES[(Elasticsearch)] --> KB[Kibana]
  J -->|build result| M[Email]
```

## Source control and collaboration

The code lives in a GitHub repository. Work is done on a branch, then brought into `main` through a pull request, so the main line always holds reviewed, working code. Commit messages describe what changed and why, and the history records the steps of the project: the storage layer, the services, the web application, the DevOps files, then the later features (categories, maps, place names, the public feed, decline expiry, realistic demo data). Secrets are never committed: `.env`, key files and the Ansible vault password are ignored, and the encrypted vault is the only secret-bearing file in the repository.

GitHub Actions (`.github/workflows/ci.yml`) also runs on every push to `main` and every pull request: one job installs, type-checks and tests the backend on Node 22, and another builds and type-checks the web application. This gives quick feedback on a pull request, while Jenkins is responsible for building and deploying.

## Continuous integration with Jenkins

The `Jenkinsfile` defines a declarative pipeline. It polls the repository every minute (`pollSCM('* * * * *')`), so no webhook or public address is needed on a laptop.

| Stage | What it does |
|---|---|
| **Checkout** | Fetches the latest commit |
| **Install** | `npm ci` installs the exact versions in the lock file |
| **Typecheck** | `npm run typecheck` over all services and the shared library |
| **Test** | Starts a throwaway RabbitMQ container (named per build) and runs `npm test`, so the six broker tests run too; the container is removed afterwards |
| **Security audit** | `npm audit` for known vulnerable dependencies; reported but not failing the build |
| **Build images** | Builds six Docker images, one per service and one for the web app, each tagged with the build number and `latest` |
| **Image scan (Trivy)** | Scans all six images for known vulnerabilities and fails the build on any HIGH or CRITICAL issue that has a fix; saves a vulnerability report and an SBOM per image as build artifacts (see the next section) |
| **Push images** | Logs in to Docker Hub with a stored credential and pushes both tags |
| **Deploy to Kubernetes** | Runs the Ansible playbook with the vault password supplied as a Jenkins credential file, passing the Docker Hub user and the image tag |
| **Post** | On success or failure, sends an email with the job name, build number and result |

Credentials (`dockerhub-creds`, `ansible-vault-pass`) are held in Jenkins' credential store and injected only into the steps that need them, so they never appear in the repository or the console output. A build that fails at any stage stops there, so a broken commit is never deployed.

![Jenkins stage view of build 11: every stage passed (the security audit is flagged as a warning because it reports findings without failing the build)](screens/17-jenkins-build.png)

The run above was started automatically by a commit (*Started by an SCM change*). Checkout, install, type check and tests took about half a minute, building the six images 33 seconds, pushing them to Docker Hub almost three minutes and the Ansible deployment two minutes. The orange mark on *Security audit* is deliberate: `npm audit` reports advisories without failing the build.

The pipeline publishes the images to Docker Hub, from where the cluster pulls them:

![Docker Hub repositories created by the pipeline](screens/18-dockerhub.png)

Commands used to set up and inspect Jenkins:

```bash
# Jenkins runs locally on port 8080; the job is a Pipeline from SCM that reads the Jenkinsfile
open http://localhost:8080/job/spe_final_proj/

# What the Test stage does by hand: a throwaway broker, then the test suite
docker run -d --name rabbitmq-ci -p 5672:5672 rabbitmq:3.13-alpine
RABBITMQ_URL=amqp://guest:guest@localhost:5672 npm test
docker rm -f rabbitmq-ci
```

## Containers with Docker

Each backend service has a small Dockerfile based on `node:22-alpine` that installs dependencies and runs the TypeScript directly with `tsx`. The web application uses a **multi-stage** Dockerfile: the first stage installs and builds, and the final stage contains only the built output, which keeps the image small. Every image runs as the unprivileged `node` user.

| Image | Contents |
|---|---|
| `emergency-request-service` | Request Service |
| `emergency-matching-service` | Matching Service |
| `emergency-auth-service` | Auth Service |
| `emergency-coordinator` | Coordinator |
| `emergency-storage-node` | Storage node |
| `emergency-web` | Web application (multi-stage build) |

The images are published, publicly, under the Docker Hub account `revanth668hehe`:

| Image | Docker Hub page |
|---|---|
| `emergency-web` | <https://hub.docker.com/r/revanth668hehe/emergency-web> |
| `emergency-auth-service` | <https://hub.docker.com/r/revanth668hehe/emergency-auth-service> |
| `emergency-matching-service` | <https://hub.docker.com/r/revanth668hehe/emergency-matching-service> |
| `emergency-request-service` | <https://hub.docker.com/r/revanth668hehe/emergency-request-service> |
| `emergency-storage-node` | <https://hub.docker.com/r/revanth668hehe/emergency-storage-node> |
| `emergency-coordinator` | <https://hub.docker.com/r/revanth668hehe/emergency-coordinator> |

Each is tagged with the Jenkins build number and `latest`.

### Docker Compose

`docker-compose.yml` starts the whole system on one machine with a single command, `docker compose up -d --build`. It defines the broker, three coordinators, nine storage nodes with a named volume each, the Auth, Request and Matching services, the web app and, under an optional profile, the ELK stack. Health checks make containers start in a sensible order, and the Request and Auth services only start once the coordinators are healthy. This file is also the quickest way to try the failure drills, since a container can simply be stopped.

## Configuration management with Ansible

`ansible/deploy.yml` runs four roles in order.

| Role | Responsibility |
|---|---|
| `minikube` | Starts the local cluster if needed, enables the metrics server that the autoscalers depend on, and records the cluster address |
| `secrets` | Creates the namespace, then the RabbitMQ and authentication Secrets from values in the vault, only if they do not exist yet |
| `app` | Applies the Kubernetes manifests with the Docker Hub user and build number substituted into the image names, waits until everything is ready, and **rolls the stateless services back** if a new version does not become healthy; then checks that the web page answers |
| `elk` | Deploys Elasticsearch, Logstash, Kibana and Filebeat, waits for them and imports the saved Kibana dashboard |

Passwords and keys (the RabbitMQ password, the token signing keys, the email key and the administrator password) are stored in `ansible/group_vars/all/vault.yml`, encrypted with **Ansible Vault**. Only the vault password, which Jenkins holds, can read them. The result is a deployment that can be repeated on any machine, from a clean state, with no manual steps and no secrets in plain text.

## Orchestration with Kubernetes

The `k8s/` directory holds twelve manifests in the order they should be applied.

| Kind | What it gives us |
|---|---|
| **StatefulSets** for storage nodes (three, one per shard, three replicas each) and coordinators (three) | Stable names such as `storage-s1-2` that the election and replication logic depend on, and a persistent volume per node |
| **Deployments** for Request, Auth, Matching and Web | Stateless, replaceable pods |
| **Services** | Stable addresses inside the cluster; the web service is exposed outside |
| **Secrets** and **ConfigMaps** | Keys and settings kept out of the images |
| **PersistentVolumeClaims** | Each node's data survives a pod restart |
| **Probes** | A *readiness* probe keeps a starting pod out of service until it answers; a *liveness* probe restarts a hung one |
| **PodDisruptionBudgets** | At most one node of a shard may be taken down at once during maintenance, so a quorum always remains |
| **NetworkPolicies** | Deny all inbound traffic by default; allow only the paths the system needs (users to the web app, web to the services, services to the coordinators, coordinators to the nodes) |
| **HorizontalPodAutoscalers** | See below |
| **SecurityContext** | Non-root user, no privilege escalation, all capabilities dropped, default seccomp profile |

### Autoscaling

| Deployment | Minimum | Maximum | Target |
|---|---|---|---|
| Request Service | 2 | 6 | 60 percent CPU |
| Matching Service | 1 | 4 | 60 percent CPU |
| Web | 2 | 4 | 60 percent CPU |

Scale-up is immediate when load rises; scale-down waits 120 seconds of stability so the replica count does not oscillate. Scaling the matcher is safe because assignments are made with compare-and-set. Scaling the Request Service is safe because it is stateless.

> **Screenshot to add:** `kubectl get hpa -n emergency -w` during a load test, and `kubectl get pods -n emergency`.

## Zero-downtime updates (live patching)

Every push is built and deployed while the old version keeps serving. The relevant settings are:

| Setting | Effect |
|---|---|
| `RollingUpdate` with `maxSurge: 1`, `maxUnavailable: 0` | A new pod starts first; an old one is removed only after the new one is ready, so capacity never drops |
| Readiness probe | Traffic reaches a new pod only after its health check passes; a broken version never gets traffic |
| `minReadySeconds: 5` | A new pod must stay ready for five seconds, catching one that starts and then crashes |
| At least two replicas of the web, request and auth services | One can be replaced while another serves |
| `preStop` sleep of 5 s, 30 s grace period | A stopping pod finishes requests already routed to it |
| `revisionHistoryLimit: 5` | The last versions are kept for rollback |
| Ansible rescue block | If a new version never becomes ready, `kubectl rollout undo` restores the previous one and the build fails |

`scripts/zero-downtime-check.sh` requests the site every half second while a rollout happens and prints the count of failures, which should end at zero. The stateful parts update one pod at a time and the disruption budgets prevent a shard from losing more than one node.

## Centralised logging with the ELK stack

Each service writes one JSON object per line: timestamp, level, service name, method, path, status code, duration and a request id. In Kubernetes, Filebeat runs on the node and reads the container logs; in Compose it reads the Docker logs. It ships them to Logstash, which parses the JSON into fields, drops development email lines so that codes and addresses are never stored, and creates a `route` field by replacing identifiers in the path with `:id`, so that `/requests/9f3a...` and `/requests/b2c1...` count as one endpoint. Elasticsearch stores them in a daily index `emergency-logs-YYYY.MM.dd`, and Kibana shows an imported dashboard named *emergency-overview*.

```mermaid
%% caption: Logging pipeline
flowchart LR
  S[Services<br/>JSON lines] --> F[Filebeat] --> L[Logstash<br/>parse, drop, add route] --> E[(Elasticsearch<br/>daily indexes)] --> K[Kibana<br/>emergency-overview]
```

The dashboard answers the questions an operator asks first: how many requests per endpoint, the split of status codes (and so the error rate), the slowest endpoints, which service is busiest, and what the errors say.

![Kibana dashboard: request count, client and server errors, average response time, requests over time and status codes](screens/19-kibana-1.png)

![Kibana dashboard: requests per service and average response time by service](screens/20-kibana-2.png)

![Kibana dashboard: slowest endpoints, most frequent errors and the raw application logs](screens/21-kibana-3.png)

In the captured period the dashboard shows 232 requests, 6 client errors (all the same message, a wrong email or password, status 401), no server errors and an average response time of about 59 ms. The *slowest endpoints* table lists `/auth/register` first, as expected for a request that hashes a password with Argon2id and sends an email. The *application logs* panel at the bottom holds the 3,086 raw log lines behind these numbers.

## Image scanning with Trivy (DevSecOps gate)

A pipeline that builds and ships images automatically should also refuse to ship a vulnerable one. After the images are built and before anything is pushed, the *Image scan (Trivy)* stage runs **Trivy** (as a container, so nothing is installed on the Jenkins machine) on each of the six images:

```bash
trivy image --format cyclonedx --output <name>-sbom.json <image>          # SBOM: every package inside the image
trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 <image>   # the gate
```

The gate fails the build (so nothing is pushed or deployed) when an image contains a HIGH or CRITICAL vulnerability for which a fixed version exists. Issues with no available fix are ignored, because nobody can act on them. The vulnerability report and the SBOM (CycloneDX format) of every image are archived with the build, so each release has a record of exactly what it contained.

**What the first scan found, and what we did about it.** Run on the images as they were, the gate failed: the request-service image alone had 40 HIGH or CRITICAL findings (5 CRITICAL). They came from three places, and each was fixed at its source:

| Finding | Cause | Fix |
|---|---|---|
| `vitest`, `vite`, `tinypool` and a Go standard-library issue inside `esbuild` | Test tooling was installed into the runtime images, because the Dockerfiles ran a plain `npm install` | Move `tsx` (needed at run time) to the production dependencies and install with `npm install --omit=dev` |
| `mongodb` driver (CRITICAL) | An outdated driver version | Upgrade `mongodb` from 6.x to 7.x; type checking and all tests still pass |
| `tar`, `brace-expansion`, `cross-spawn`, `pacote` and others | npm's own bundled packages inside the Node base image; npm is only needed to install, not to run | Remove npm from the runtime images after installing, and start the services with the local `tsx` binary instead of `npx` |

After these changes all six images report **0 HIGH and 0 CRITICAL** findings, the stack starts healthy, the 341 tests pass and the end-to-end script gives 16 passed, 0 failed. The side effect is a smaller and safer image: with no npm and no test tools, there is less for an attacker to use.

> The Jenkins run shown earlier (build 11) predates this stage; later builds contain the extra *Image scan (Trivy)* step between *Build images* and *Push images*.

## Putting it together

| Concern | Tool |
|---|---|
| Image vulnerability scanning and SBOM | Trivy |
| Source control and review | Git, GitHub pull requests |
| Build, test, audit, publish | Jenkins, GitHub Actions |
| Packaging | Docker, Docker Hub |
| Repeatable deployment and secrets | Ansible, Ansible Vault |
| Running, healing, scaling, updating | Kubernetes |
| Logs and dashboards | ELK |

# Challenges, limitations and future work

## Challenges and how they were solved

| Challenge | Solution |
|---|---|
| Two matchers claiming one resource | Compare-and-set on a version, with the claim storing its owning request so a crash mid-way can be completed |
| A coordinator being a single point of failure | Three coordinators, Bully election, fencing epochs so a stale leader cannot write |
| A node returning with old data | A `syncing` state, newest-version reconciliation under a per-key lock, tombstones so deletes are not undone |
| Messages lost or processed twice | Publisher confirms, manual acks, retry queue, dead-letter queue, idempotent processing, a sweeper |
| A user's double click creating two requests | Idempotency keys derived from the caller and the key |
| Keeping tokens away from page scripts | Server functions with `HttpOnly` cookies |
| Vulnerable libraries inside images | Trivy gate in Jenkins; production-only dependencies; npm removed from runtime images |
| Changing categories without breaking history | Categories as records, soft delete, retired categories still valid on existing data |
| Showing a map without a paid API | Leaflet and OpenStreetMap with Nominatim; place names stored with the coordinates |
| A declined match looping forever | The decline is remembered for 24 hours, then the resource may be offered again |
| Updating a live system | Rolling updates, readiness probes, minimum ready time, automatic rollback |

## Known limitations

- **Single machine.** The cluster is a minikube or Compose environment, so the effect of real network partitions was simulated, not observed.
- **The coordinator is not a replicated log.** Locks live in the leader's memory and only the leader works, so the standbys add availability, not throughput. If the coordinators cannot reach each other but can reach storage, they fence each other off and the system answers `503` until the link returns.
- **The shard count is fixed.** Hash-modulo placement would move most keys if shards were added.
- **Tombstones are never purged,** and listing reads all records before paging.
- **Distances are straight-line,** not road distances, and the search scans every resource of a category rather than using a spatial index.
- **Matching is greedy:** each request is served in priority order with the nearest resource, not by a global optimum.
- **Email depends on a provider.** Without credentials the system prints codes to its log (console mode).
- **Trivy checks known vulnerabilities only.** Images are not yet signed (for example with Cosign), and the SBOMs are archived but not checked at deploy time.
- **The map needs internet** for tiles and place search.
- **Jenkins polls** instead of using a webhook, because a laptop has no public address.
- **MongoDB Atlas persistence** is exercised by hand, not by the automated tests.

## Future work

1. Replace the coordinator's in-memory locks with a Raft-based replicated log, so that every coordinator can serve.
2. Consistent hashing (or range-based sharding with rebalancing) so shards can be added online.
3. A geohash or R-tree index for the nearest-resource search, and road distances from a routing engine.
4. Tombstone clean-up and compaction.
5. Push notifications (web push or SMS) for assignments, instead of email and polling.
6. Optimal assignment (for example by solving a min-cost matching over all waiting requests) instead of a greedy order.
7. Prometheus and Grafana for metrics next to the logs, and distributed tracing across services.
8. Multi-cluster or multi-region deployment, and a managed Kubernetes cluster.
9. A mobile application, and a Background Sync service worker so offline changes are sent even when the app is closed.

# Conclusion

The project delivers a working emergency coordination platform whose engineering goes beyond a typical application. Requests and resources are held in a sharded, replicated store that survives the loss of nodes and of coordinators, and whose consistency rests on well-understood ideas: quorums, versions, compare-and-set, fencing and reconciliation. Matching is asynchronous, fair and safe to repeat. Access is controlled on the server for three distinct roles. The user interface is practical: free maps, readable place names, role dashboards, an administrator who runs deliveries, and offline use.

Around it sits a complete delivery pipeline: automated tests, a Jenkins pipeline, container images, an Ansible deployment with encrypted secrets, a Kubernetes cluster with autoscaling, disruption budgets and network policies, rolling updates that do not interrupt users, and centralised logs with a dashboard. The 341 automated tests and the failure drills show that the behaviour claimed in this report is the behaviour the system has.

# Appendix A: API reference

## Request Service (port 3005)

| Method and path | Who | Purpose |
|---|---|---|
| `POST /requests` | Requester | Create a request (accepts `Idempotency-Key`) |
| `GET /requests` | Administrator | List all requests (paged) |
| `GET /requests/mine` | Requester | List own requests |
| `GET /requests/:id` | Owner, administrator, assigned provider | Read one request |
| `PUT /requests/:id/status` | Owner (cancel), administrator | Change status along allowed transitions |
| `POST /resources` | Provider | Register a resource (accepts `Idempotency-Key`) |
| `GET /resources` | Any signed-in user | List resources (filter by type, status) |
| `PUT /resources/:id/status` | Owning provider | Make available or withdraw |
| `GET /assignments/mine` | Provider | Requests assigned to own resources |
| `POST /assignments/:requestId/accept` | Provider | Accept an assignment |
| `POST /assignments/:requestId/reject` | Provider | Decline; the request returns to pending |
| `GET /categories`, `POST /categories`, `DELETE /categories/:slug` | Read: all; write: administrator | Manage categories |
| `GET /stats` | Any signed-in user | Counts by status and category |
| `GET /feed`, `GET /feed/resources` | Any signed-in user | Anonymised public feeds |
| `GET /system`, `GET /cluster` | Administrator | System health |
| `GET /health` | Anyone | Liveness |

## Auth Service (port 3008)

| Method and path | Purpose |
|---|---|
| `POST /auth/register`, `/auth/verify`, `/auth/resend` | Sign up and confirm the emailed code |
| `POST /auth/login`, `/auth/refresh`, `/auth/logout`, `GET /auth/me` | Session handling |
| `POST /auth/forgot`, `/auth/reset` | Password reset |
| `GET /admin/users`, `POST /admin/users`, `PUT /admin/users/:id/status` | Administrator account tools |

## Coordinator (internal, port 3006)

| Method and path | Purpose |
|---|---|
| `PUT`, `GET`, `DELETE /internal/data/:key` | Replicated write, quorum read, tombstone delete |
| `POST /internal/cas/:key` | Compare-and-set |
| `GET /internal/list?prefix=` | Cross-shard listing |
| `POST /internal/nodes/register`, `/internal/nodes/heartbeat` | Node membership |
| `GET /cluster/status`, `/health`, `/ready` | Leader, epoch, probes |

# Appendix B: Configuration

| Variable | Used by | Meaning | Default |
|---|---|---|---|
| `MATCH_RADIUS_KM` | Matching | One fixed radius for every request (otherwise by severity) | by severity |
| `DECLINE_RETRY_HOURS` | Matching | How long a declined resource is withheld | 24 |
| `COORDINATOR_URLS` | Services, nodes | All coordinator addresses, tried in turn | |
| `SHARD_PEERS`, `SHARD_ELECTION` | Nodes, coordinators | Per-shard primary election | enabled in Compose and Kubernetes |
| `DATA_DIR` | Storage nodes | Directory for the JSON snapshot | memory only |
| `MONGODB_URI` | Storage nodes | MongoDB Atlas persistence | off |
| `RABBITMQ_URL` | Request, Matching | Broker address | |
| `EMAIL_PROVIDER` | Auth | `brevo` or `console` | `console` |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | Auth | The first administrator | |

# Appendix C: Demo accounts

The demo data uses real places around Hyderabad and Sangareddy. All demo accounts use the password given in the demonstration environment.

| Role | Account |
|---|---|
| Administrator | `admin@gmail.com` |
| Requester | `asha@demo.example`, `ravi@demo.example` |
| Resource provider | `meera@demo.example`, `kiran@demo.example` |

`node scripts/seed-demo.mjs` loads twelve resources and eleven requests in different states, so every screen has something to show.

# Appendix D: Terminal commands

## Run the whole system with Docker Compose

```bash
docker compose up -d --build            # build and start everything (broker, 3 coordinators, 9 nodes, services, web)
docker compose ps                       # see that all containers are healthy
docker compose logs -f request-service  # follow one service's log
docker compose down                     # stop (data stays in the volumes)
docker compose --profile elk up -d      # also start Elasticsearch, Logstash, Kibana, Filebeat
```

The web app is then at <http://localhost:3000>, RabbitMQ's console at <http://localhost:15672> and Kibana at <http://localhost:5601>.

## Build, check and test

```bash
npm ci                                  # install the exact locked versions
npm run typecheck                       # all services and the shared library
cd web && npx tsc --noEmit && cd ..     # the web application
npm test                                # 341 tests (6 need a live RabbitMQ)
node scripts/seed-demo.mjs              # load the demo resources and requests
MODE=compose node scripts/e2e.mjs       # whole-system scenario against the running stack
```

## Failure drills (Docker Compose)

```bash
docker compose stop storage-s1-a                 # one node down: still works
docker compose stop storage-s1-a storage-s1-b    # two nodes of a shard: that shard returns 503
docker compose start storage-s1-a storage-s1-b   # they sync and rejoin
docker compose kill -s SIGSTOP coordinator-3     # freeze the leader coordinator
docker compose kill -s SIGCONT coordinator-3     # wake it: it is fenced off and steps down
docker compose stop rabbitmq                     # requests still accepted as PENDING
docker compose start rabbitmq                    # the sweeper queues them again
curl -s localhost:3006/cluster/status            # who leads, and the current epoch
```

## Quorum and sharding by hand

```bash
curl -s localhost:4001/health                    # one storage node: state, term, persistence
curl -s localhost:3006/internal/list?prefix=request:   # (internal) list across all shards
```

## Deploy with Ansible and Kubernetes

```bash
ansible-playbook ansible/deploy.yml \
  -e dockerhub_user=revanth668hehe -e image_tag=latest \
  --vault-password-file ~/.vault_pass

kubectl get pods -n emergency                    # every pod and its state
kubectl get hpa -n emergency -w                  # autoscalers while load changes
kubectl get pdb,networkpolicy -n emergency       # disruption budgets and network rules
kubectl logs -n emergency deploy/request-service # a service's log
kubectl rollout status deployment/web -n emergency
kubectl rollout undo deployment/web -n emergency # manual rollback
scripts/zero-downtime-check.sh                   # count failures during a rollout (should be 0)
minikube service web -n emergency --url          # address of the web app
```

## Secrets

```bash
ansible-vault edit ansible/group_vars/all/vault.yml   # edit the encrypted secrets
node scripts/gen-auth-secrets.mjs                      # generate token signing keys
```
