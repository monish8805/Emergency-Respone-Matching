# Live patching (updates without downtime)

Every push to Git is built by Jenkins, pushed to Docker Hub and deployed by Ansible. The deploy replaces
the running pods **one at a time while the old ones keep serving**, so users never see an outage.

## How it works

| Setting (in `k8s/`) | Effect |
|---|---|
| `strategy: RollingUpdate`, `maxSurge: 1`, `maxUnavailable: 0` | A new pod is started first; an old pod is removed only after the new one is Ready. Capacity never drops. |
| `readinessProbe` | Traffic goes to a new pod only after its health check passes. A broken version never receives traffic. |
| `minReadySeconds: 5` | A new pod must stay Ready for 5 seconds before it counts, which catches a pod that starts and then crashes. |
| `replicas: 2` for `web` (and `request-service`, `auth-service`) | Two pods behind each Service. The HPA minimum for `web` is 2 as well. |
| `preStop: sleep 5` and `terminationGracePeriodSeconds: 30` | An old pod keeps serving for 5 seconds after it is told to stop, so requests already routed to it finish. |
| `revisionHistoryLimit: 5` | The last versions are kept for a rollback. |
| Ansible `rescue` in `roles/app` | If a new version never becomes Ready, `kubectl rollout undo` restores the previous one and the build fails. |

The stateful parts (storage nodes, coordinators, RabbitMQ) are StatefulSets: they update one pod at a time and
PodDisruptionBudgets stop more than one node of a shard from being down. The matching service has one replica;
during an update two briefly run side by side, which is safe because assignments use compare-and-set.

## Showing it in the demo

```bash
scripts/zero-downtime-check.sh                      # terminal 1: requests the site every 0.5 s
# terminal 2: change something visible and push it, or force a rollout:
kubectl -n emergency rollout restart deployment/web
kubectl -n emergency rollout status deployment/web
```
The counter in terminal 1 should end with `failed: 0`. Refresh the browser to see the new version.
To show a rollback: deploy an image that fails its health check; the old version keeps serving and Ansible undoes the rollout.

## Limits

- Browsers keep an open page until it is refreshed; the offline service worker loads pages from the network first, so a refresh gets the new version.
- A user in the middle of a request when the 30-second grace period ends would get an error; requests here are short.
- Database changes that are not backward compatible need two releases (add, then remove). None are needed so far.
