import {
  byPriority,
  claimsOf,
  releaseUnits,
  REQUEST_PREFIX,
  RESOURCE_PREFIX,
  resourcePrefix,
  chooseResource,
  createRemainder,
  type EmergencyRequest,
  type KeyValueStore,
  type Resource,
} from "@emergency/shared";

// Gives back units still held for a request that no longer needs them. This happens when a service
// stops between finishing (or cancelling) a request and releasing its units. A claim for a PENDING
// request is left alone: it is a half-finished match, which the next attempt completes.
export async function releaseStaleClaims(store: KeyValueStore): Promise<number> {
  // Resources first: a request always exists before anything is claimed for it.
  const claimed = (await store.list<Resource>(RESOURCE_PREFIX)).filter((e) => Object.keys(claimsOf(e.value)).length > 0);
  if (claimed.length === 0) return 0;
  const requests = new Map((await store.list<EmergencyRequest>(REQUEST_PREFIX)).map((e) => [e.value.id, e.value]));
  let released = 0;
  for (const { key, value, version } of claimed) {
    const stale = Object.keys(claimsOf(value)).filter((requestId) => {
      const request = requests.get(requestId);
      const needed =
        request &&
        (request.status === "PENDING" ||
          ((request.status === "ASSIGNED" || request.status === "IN_PROGRESS") && request.resourceId === value.id));
      return !needed;
    });
    if (stale.length === 0) continue;
    // Compare-and-set: if the resource changed since it was read, leave it for the next sweep.
    if (await store.cas(key, version, stale.reduce(releaseUnits, value))) released += stale.length;
  }
  return released;
}

// Safety net: re-queues requests that are still PENDING after minAgeMs, so a job that was never
// published (broker down) or got lost is not stuck forever, and a request that waited for a
// resource gets matched once one is registered.
//
// It only queues a request when queueing can achieve something:
//  - a free resource could serve it now, or
//  - a crashed matcher left a half-finished claim for it (the next match attempt completes it).
// Requests nobody can serve yet are skipped, so unmatchable requests cost nothing instead of
// being matched again and again on every sweep (which grew with pending requests x matchers).
// Duplicates are harmless: matching is idempotent.
export async function sweepPending(
  store: KeyValueStore,
  publish: (requestId: string) => Promise<void>,
  minAgeMs: number,
  options: { radiusKm?: number; now?: () => number } = {},
): Promise<number> {
  const { radiusKm, now = Date.now } = options;
  await releaseStaleClaims(store);
  const all = (await store.list<EmergencyRequest>(REQUEST_PREFIX)).map((e) => e.value);
  // A split request whose remainder was never written (the matcher stopped in between).
  const ids = new Set(all.map((r) => r.id));
  for (const parent of all) if (parent.remainder && !ids.has(parent.remainder.id)) await createRemainder(store, parent);
  const requests = all
    .filter((r) => r.status === "PENDING" && now() - Date.parse(r.createdAt) >= minAgeMs)
    .sort(byPriority(now()));
  if (requests.length === 0) return 0;

  // Only the types somebody is waiting for are fetched.
  const types = [...new Set(requests.map((r) => r.type))];
  const resources = (await Promise.all(types.map((t) => store.list<Resource>(resourcePrefix(t)))))
    .flat()
    .map((e) => e.value);
  let queued = 0;
  for (const request of requests) {
    const halfClaimed = resources.some((r) => request.id in claimsOf(r));
    if (!halfClaimed && !chooseResource(request, resources, radiusKm, now())) continue;
    await publish(request.id);
    queued++;
  }
  return queued;
}
