# Demo commands

Run everything in an **Ubuntu (WSL) terminal**, from the project folder:

```bash
cd "/mnt/d/sem7/spe/proj/Emergency-Respone-Matching"
```

- **Part A:** coordinator leader election on Kubernetes
- **Part B:** storage replicas and quorum on Docker Compose

Run only one setup at a time.

---

# Part A: Coordinator leader election (Kubernetes)

There are **2 coordinator pods**: one leader and one standby. They compete for a Kubernetes Lease, and the pod holding it is the leader.

## A1. Start the cluster

```bash
docker compose stop          # frees memory for minikube
minikube start               # if the cluster already exists
```

First time only (no cluster yet):

```bash
bash scripts/deploy-k8s.sh
```

> **Known issue:** the script ends with `timed out waiting for the condition` on the coordinator. It waits for both coordinator pods to be ready, but a standby is never ready. The pods are still deployed. See A3.

## A2. Show the coordinator pods

```bash
kubectl -n emergency get pods -l app=coordinator -o wide
```

| READY | Meaning |
|---|---|
| `1/1 Running` | Leader |
| `0/1 Running` | Standby (running, but receives no traffic) |

## A3. If you see 3 coordinator pods

The rollout is stuck: two new pods cannot become ready while the old pod holds the Lease. Delete the old leader before the demo:

```bash
kubectl -n emergency delete pod $(kubectl -n emergency get lease coordinator -o jsonpath='{.spec.holderIdentity}')
sleep 20
kubectl -n emergency get pods -l app=coordinator
```

Expected: 2 pods, one `1/1` and one `0/1`.

## A4. Show who the leader is

```bash
kubectl -n emergency get pods -l app=coordinator
OLD=$(kubectl -n emergency get lease coordinator -o jsonpath='{.spec.holderIdentity}')
echo "Current leader: $OLD"
kubectl -n emergency get endpoints coordinator
```

The endpoint list contains only the leader's address.

## A5. Watch the leader (second terminal)

```bash
while true; do
  echo "$(date +%T)  leader=$(kubectl -n emergency get lease coordinator -o jsonpath='{.spec.holderIdentity}')"
  sleep 1
done
```

Press `Ctrl+C` to stop.

## A6. Delete the leader (first terminal)

```bash
kubectl -n emergency delete pod $OLD
```

The name in the second terminal should change within a few seconds.

## A7. Confirm the new leader

```bash
sleep 15
NEW=$(kubectl -n emergency get lease coordinator -o jsonpath='{.spec.holderIdentity}')
echo "Old leader: $OLD"
echo "New leader: $NEW"

kubectl -n emergency get pods -l app=coordinator
kubectl -n emergency logs $NEW --tail=20
```

Expected:

- A different pod holds the Lease and is `1/1`.
- Its log says `is now the leader`, followed by the storage nodes being reconciled.
- A replacement pod appears as `0/1` standby.

**What to say:** "I deleted the leader. It released the Lease while shutting down, a standby took it over, and Kubernetes created a new pod to be the standby."

- The next leader cannot be chosen in advance: whichever standby gets the Lease first wins.
- If the leader crashed without releasing the Lease, takeover would take about 15 seconds (the Lease duration).
- Leader election is used only for the coordinator. Storage nodes use quorum and have no leader.

## A8. Stop

```bash
minikube stop
```

---

# Part B: Storage replicas and quorum (Docker Compose)

3 shards, each with 3 storage containers. Reads and writes need **2 of 3**.

## B1. Setup

```bash
docker compose up -d
docker compose ps

# shows every storage node that holds your request
copies() {
  for p in $(seq 4001 4009); do
    n=$(curl -s -m 2 localhost:$p/health | jq -r .nodeId)
    curl -s -m 2 localhost:$p/internal/dump |
      jq -r --arg k "request:$ID" --arg n "$n" '.[] | select(.[0]==$k) | "\($n)  status=\(.[1].status)  version=\(.[2])"'
  done
}
```

The UI is at http://localhost:3000.

## B2. Register a resource and create a request

```bash
LOC="Demo-$(date +%s)"

curl -s -X POST localhost:3005/resources -H 'content-type: application/json' \
  -d "{\"type\":\"water\",\"location\":\"$LOC\"}" | jq

ID=$(curl -s -X POST localhost:3005/requests -H 'content-type: application/json' \
  -d "{\"type\":\"water\",\"location\":\"$LOC\",\"details\":\"demo\"}" | jq -r .id)
echo $ID
```

## B3. Check that it is assigned

```bash
sleep 3
curl -s localhost:3005/requests/$ID | jq
docker compose logs --since 1m matching-service
copies
```

Expected: `ASSIGNED`, and 3 copies with the same version.

## B4. Watch the heartbeats (second terminal)

Each storage node pings the coordinator every 2 seconds. A node is marked down after 6 seconds without a ping.

```bash
while true; do
  out=$(curl -s localhost:3006/health | jq -r '.nodes[] | "\(.id)  \(.status)  last ping \(.lastSeen[11:23])  (\(now - (.lastSeen | sub("\\.[0-9]+Z$";"Z") | fromdateiso8601) | floor)s ago)"')
  clear; date -u +%T; echo "$out"; sleep 1
done
```

Optional, to see the ping messages themselves (not tested; downloads the `netshoot` image):

```bash
docker run --rm --net container:$(docker compose ps -q coordinator) nicolaka/netshoot \
  tcpdump -l -i any -A -s0 'tcp dst port 3006' | grep --line-buffered -oE '\{"id":"s[0-9]-[abc]","bootId":"[^"]+"\}'
```

## B5. Delete one replica

```bash
for s in 0 1 2; do curl -sf localhost:$((4001+s*3))/internal/data/request:$ID >/dev/null && SHARD=$s; done
NODE=storage-s$SHARD-a
echo $NODE; docker compose ps -q $NODE      # note the old container id

docker compose rm -sf $NODE
sleep 10
docker compose ps -a $NODE
curl -s localhost:3006/health | jq -c '.nodes[] | {id,status}'
```

Expected: the container is gone and that node is `down`.

## B6. The system still works

```bash
curl -s localhost:3005/requests/$ID | jq

curl -s -X PUT localhost:3005/requests/$ID/status -H 'content-type: application/json' \
  -d '{"status":"COMPLETED"}' | jq
copies
```

Expected: reads and writes succeed; two copies, both `COMPLETED`.

## B7. Create a new container

```bash
docker compose up -d --no-deps $NODE
sleep 15
docker compose ps -q $NODE                  # different id
docker compose logs --since 1m coordinator
copies
```

Expected: the node `is back, reconciling`, then `is up`; all 3 copies match.

**What to say:** "I deleted one replica. The other two formed a quorum, so reads and writes continued. The new container reloaded its saved records from MongoDB, and the coordinator copied over the update it missed."

## B8. Remove the whole shard

```bash
docker compose rm -sf storage-s$SHARD-{a,b,c}
sleep 10

curl -i -s localhost:3006/internal/data/request:$ID     # by key, through the coordinator
curl -i -s localhost:3005/requests/$ID                  # through the public API
curl -s localhost:3006/health | jq -c '.shards[]'
```

Expected: both reads return `503`, and that shard shows `live: 0`.

While a shard is down:

- Records on the other shards can still be read.
- Listing requests or resources (including in the UI) returns `503`.
- New requests are not matched.

**What to say:** "`503` means temporarily unavailable, not deleted. The system refuses to answer rather than return possibly wrong data."

## B9. Bring the shard back

```bash
docker compose up -d --no-deps storage-s$SHARD-{a,b,c}
sleep 20
curl -s localhost:3006/health | jq -c '.shards[]'
curl -s localhost:3005/requests/$ID | jq
```

## B10. Stop

```bash
docker compose stop
```
