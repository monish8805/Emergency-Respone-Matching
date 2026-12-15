## 1. Project and objective

**Emergency Resource Matching System** is a microservices application that connects people who urgently need help (water, food, medicine, ambulances, hospital beds, shelter, transport) with the providers who can supply it. Requesters post requests, providers register resources, and a background matcher assigns the nearest suitable resource, most urgent first. An administrator follows each delivery to completion. Locations are chosen on a free OpenStreetMap map.

As the course asks, the focus is the **DevOps pipeline**: a single push to GitHub flows automatically through build, test, image, push and deploy to a local Kubernetes cluster, where the running system is observable in Kibana. The application itself is also non-trivial: three shards of replicated storage with quorum, a coordinator with leader election and fencing, and RabbitMQ with retry and dead-letter queues. That gives the pipeline real failure behaviour to deploy, scale and observe.

Repository: <https://github.com/monish8805/Emergency-Respone-Matching> <br>Images: <https://hub.docker.com/u/revanth668hehe>

## 2. Architecture

```mermaid
%% caption: Application and delivery architecture
flowchart TB
  subgraph Dev[Delivery pipeline]
    G[GitHub] -->|poll 1 min| J[Jenkins] --> H[(Docker Hub)]
    J -->|ansible-playbook + Vault| A[Ansible]
  end
  subgraph K[Kubernetes - minikube, namespace emergency]
    W[Web x2-4] --> RS[Request Service x2-6]
    W --> AU[Auth Service x2]
    RS --> Q[(RabbitMQ)]
    Q --> M[Matching Service x1-4]
    RS --> C[Coordinators x3<br/>Bully election + epochs]
    M --> C
    AU --> C
    C --> S[Storage: 3 shards x 3 nodes<br/>quorum 2 of 3]
    F[Filebeat] --> L[Logstash] --> E[(Elasticsearch)] --> KB[Kibana]
  end
  A -->|kubectl apply, rollback on failure| K
  H -->|pull images| K
```

Stateless services (web, request, auth, matching) are Deployments. Storage nodes and coordinators are StatefulSets with persistent volumes, because their stable names and disks matter for replication and elections. The details of the application layer are in the detailed report.

## 3. Tools and why they were chosen

| Stage | Tool | Rationale |
|---|---|---|
| Source control | Git, GitHub (branches and pull requests); GitHub Actions for pull-request checks | Reviewed history, quick feedback on every PR |
| CI/CD | **Jenkins** declarative pipeline, polling every minute | The course tool; polling needs no public address on a laptop |
| Image scan | **Trivy** (run as a container) | Free, no account, scans OS packages and npm libraries, produces SBOMs |
| Build and containerize | **Docker**; non-root `node:22-alpine` images; multi-stage build for the web app; Docker Compose for local runs | Small, repeatable images; one-command local environment for failure drills |
| Configuration / IaC | **Ansible** (4 roles) with **Ansible Vault** | Repeatable deploy to a clean machine, secrets never in plain text |
| Orchestration | **Kubernetes** (minikube): StatefulSets, Deployments, probes, HPAs, PodDisruptionBudgets, NetworkPolicies | Self-healing, scaling, rolling updates, isolation |
| Monitoring and observability | **ELK**: Filebeat, Logstash, Elasticsearch, Kibana; live system page in the app | Structured JSON logs from every service, a dashboard of requests, errors and latency |
| Messaging | RabbitMQ | Decouples matching from the API, with retry and dead-letter queues |

## 4. The pipeline

One push to `main` triggers Jenkins, which runs these stages in order and stops at the first failure:

1. **Checkout, Install** (`npm ci`) and **Typecheck** over every service and the shared library.
2. **Test**: starts a throwaway RabbitMQ container and runs **341 automated tests** (unit, API, cluster, race-condition and election tests).
3. **Security audit**: `npm audit` for vulnerable dependencies (reported, not blocking).
4. **Build images**: six Docker images tagged with the build number and `latest`.
5. **Image scan (Trivy)**: the security gate. Fails the build on any HIGH or CRITICAL vulnerability that has a fix, and archives a report and an SBOM per image.
6. **Push images** to Docker Hub with a stored credential.
7. **Deploy to Kubernetes**: Jenkins runs the Ansible playbook; it applies the manifests, waits until every workload is ready and **rolls back automatically** if a new version does not become healthy.
8. **Notify** by email with the build result.

![Jenkins stage view, build 11: every stage green](../screens/17-jenkins-build.png)

![Images published to Docker Hub by the pipeline](../screens/18-dockerhub.png)

## 5. Cutting-edge extension: DevSecOps and software supply chain

The extension has three parts: a vulnerability gate in the pipeline, hardened images and cluster, and zero-downtime delivery.

**Trivy gate and SBOM.** After the images are built and before anything is pushed, Jenkins runs Trivy on all six images. The build fails on any HIGH or CRITICAL vulnerability that has a fix, and every build archives a vulnerability report and a CycloneDX SBOM (the list of every package inside an image). The first scan failed: the request-service image had 40 HIGH or CRITICAL findings (5 CRITICAL). The causes were test tools (vitest, vite) shipped inside runtime images, an outdated `mongodb` driver, and npm's own packages inside the Node base image. We fixed them at the source: production dependencies only, `mongodb` upgraded to 7.x, and npm removed from the runtime images. All six images now scan at **0 HIGH and 0 CRITICAL**, still pass all 341 tests and the end-to-end script, and are smaller.

**Zero-downtime delivery.** Updates use `RollingUpdate` with `maxSurge: 1` and `maxUnavailable: 0`, readiness probes, `minReadySeconds`, a `preStop` pause and a 30 s grace period, so a new pod must be ready before an old one stops. PodDisruptionBudgets keep a quorum of every shard during maintenance. If the new version never becomes ready, Ansible runs `kubectl rollout undo` and the build fails. `scripts/zero-downtime-check.sh` requests the site every half second during a rollout and reports the failures. Horizontal pod autoscalers scale the request service (2 to 6), matching service (1 to 4) and web (2 to 4) at 60 percent CPU.

**Hardening.** Containers run as a non-root user with privilege escalation blocked, all Linux capabilities dropped and the default seccomp profile. Kubernetes `NetworkPolicy` objects deny all ingress by default and open only the required paths. Secrets are encrypted with Ansible Vault and injected as Kubernetes Secrets. The application adds Argon2id password hashing, Ed25519 signed short-lived tokens in `HttpOnly` cookies and role-based access checked on every call.

## 6. Observability

Each service writes one JSON log line per request (service, method, route, status, duration, request id). Filebeat ships them to Logstash, which parses the JSON, drops development email lines so that codes are never stored and normalises identifiers in paths so that endpoints group together. Elasticsearch keeps daily indexes and Kibana shows the *emergency-overview* dashboard: request count, 4xx and 5xx errors, average latency, status codes, traffic and latency per service, slowest endpoints and most frequent errors. In the capture below, 232 requests produced no server errors and an average latency of about 59 ms.

![Kibana dashboard: counts, latency and status codes](../screens/19-kibana-1.png)

![Kibana dashboard: slowest endpoints, errors and raw logs](../screens/21-kibana-3.png)

## 7. Challenges and how they were solved

| Challenge | Solution |
|---|---|
| Two matchers claiming the same resource | Compare-and-set on versioned records; a claim stores its owning request so a crash mid-way is completed, not leaked |
| A single coordinator is a single point of failure | Three coordinators, Bully election, fencing epochs so a stale leader is refused by the storage nodes |
| A node returning with stale data | A `syncing` state, newest-version reconciliation, tombstones so deletes are not undone |
| Messages lost or processed twice | Publisher confirms, manual acknowledgements, retry and dead-letter queues, idempotent processing, a sweeper |
| Updating without downtime or a bad release | Rolling updates, readiness probes and automatic rollback |
| Vulnerable libraries inside images | Trivy gate; production-only dependencies; npm removed from runtime images |
| Secrets in a public repository | Ansible Vault, ignored `.env`, Kubernetes Secrets |
| A free map with readable places | Leaflet with OpenStreetMap tiles and place search; the place name is stored with the coordinates |
| Running the whole stack on a laptop | Compose profiles, small resource requests, HPA limits |

**Limitations.** Metrics are collected as logs (ELK); Prometheus and Grafana are not part of the stack. Images are scanned but not yet signed (for example with Cosign). Jenkins polls instead of using a webhook. The cluster is a single minikube node, so network partitions are simulated.

## 8. Running it: minimum specs and commands

A laptop with 4 CPU cores, 8 GB of RAM free for Docker, and about 15 GB of disk. Docker Desktop, minikube, kubectl, Ansible and Node 22 are required; Jenkins runs locally on port 8080.

```bash
docker compose up -d --build                       # whole system on one machine, http://localhost:3000
npm ci && npm run typecheck && npm test            # what the pipeline's CI stages run
ansible-playbook ansible/deploy.yml -e dockerhub_user=revanth668hehe -e image_tag=latest \
  --vault-password-file ~/.vault_pass              # deploy to minikube (also run by Jenkins)
kubectl get pods,hpa -n emergency                  # cluster state and autoscalers
scripts/zero-downtime-check.sh                     # failures during a rollout should be 0
```

## 9. Team

| Name | Roll number |
|---|---|
| Gangula Monish Reddy | IMT2023575 |
| Revanth Puppala | IMT2023118 |
| K. Jitin | IMT2023057 |

Individual contributions are stated in the signed contribution statement submitted with this report. The detailed project report (64 pages) accompanies it.
