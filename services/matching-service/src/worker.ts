import {
  REQUEST_PREFIX,
  byPriority,
  chooseResource,
  createRemainder,
  freeUnits,
  grantUnits,
  claimUnits,
  claimsOf,
  distanceBetween,
  releaseUnits,
  requestKey,
  resourceKey,
  resourcePrefix,
  updateRecord,
  type EmergencyRequest,
  type KeyValueStore,
  type Resource,
} from "@emergency/shared";

export type MatchOutcome = "assigned" | "no-match" | "skipped";

interface Options {
  radiusKm?: number;
  now?: () => number;
}

// Handles one match job. Waiting requests of the same type that rank higher (severity plus waiting
// time) are served first, so a new or minor request cannot take what they are waiting for. Only
// PENDING requests are processed, so a redelivered or duplicate job is harmless.
export async function processMatch(requestId: string, store: KeyValueStore, options: Options = {}): Promise<MatchOutcome> {
  const target = await store.get<EmergencyRequest>(requestKey(requestId));
  if (!target || target.status !== "PENDING") return "skipped";
  const now = (options.now ?? Date.now)();
  const waiting = (await store.list<EmergencyRequest>(REQUEST_PREFIX))
    .map((e) => e.value)
    .filter((r) => r.status === "PENDING" && r.type === target.type && r.id !== target.id);
  for (const ahead of [...waiting, target].sort(byPriority(now))) {
    if (ahead.id === target.id) break;
    await matchAll(ahead.id, store, options);
  }
  return matchAll(requestId, store, options);
}

// Matches a request and, when it only got part of what it needs, goes on to look for the rest.
async function matchAll(requestId: string, store: KeyValueStore, options: Options): Promise<MatchOutcome> {
  const outcome = await matchOne(requestId, store, options);
  let done = outcome;
  let id = requestId;
  while (done === "assigned") {
    const part = (await store.get<EmergencyRequest>(requestKey(id)))?.remainder;
    if (!part) break;
    id = part.id;
    done = await matchOne(id, store, options);
  }
  return outcome;
}

// Safe under concurrency: units are claimed with compare-and-set, so two matchers can never hand out
// the same units. The claim records which request holds it, so a matcher that crashed between
// claiming and finishing is completed by the next attempt instead of leaking the units.
async function matchOne(requestId: string, store: KeyValueStore, options: Options): Promise<MatchOutcome> {
  const current = await store.getWithVersion<EmergencyRequest>(requestKey(requestId));
  if (!current || current.value.status !== "PENDING") return "skipped";
  const request = current.value;

  // Retried when another matcher changed the chosen resource first: it may still have units left.
  for (let attempt = 0; attempt < 10; attempt++) {
    const entries = await store.list<Resource>(resourcePrefix(request.type));

    // A previous attempt may have claimed units and died before updating the request.
    const claimed = entries.find((e) => request.id in claimsOf(e.value))?.value;
    if (claimed && request.declinedResourceIds?.includes(claimed.id)) {
      // The provider declined this resource but the units were not released yet.
      await updateRecord<Resource>(store, resourceKey(claimed.id), (r) => releaseUnits(r, request.id));
      continue;
    }
    if (claimed) return finish(store, current.version, request, claimed);

    const best = chooseResource(request, entries.map((e) => e.value), options.radiusKm);
    if (!best) return "no-match";
    const version = entries.find((e) => e.value.id === best.id)!.version;
    const claim = claimUnits(best, request.id, Math.min(request.quantity ?? 1, freeUnits(best)));
    if (await store.cas(resourceKey(best.id), version, claim)) {
      return finish(store, current.version, request, claim);
    }
  }
  throw new Error(`resources kept changing while matching ${requestId}`);
}

async function finish(
  store: KeyValueStore,
  requestVersion: number,
  request: EmergencyRequest,
  resource: Resource,
): Promise<MatchOutcome> {
  // Less than asked for: the request is reduced to what it got and the rest waits as its own request.
  const granted = grantUnits({ ...request, remainder: undefined }, claimsOf(resource)[request.id] ?? request.quantity ?? 1);
  const next: EmergencyRequest = {
    ...granted,
    status: "ASSIGNED",
    resourceId: resource.id,
    distanceKm: distanceBetween(request.location, resource.location),
    acceptedAt: undefined, // a new match has to be accepted again
  };
  if (await store.cas(requestKey(request.id), requestVersion, next)) {
    await createRemainder(store, next);
    return "assigned";
  }

  // The request changed under us. If another worker processing the same job finished it with this
  // very resource, the claim is theirs and must stay.
  const latest = await store.get<EmergencyRequest>(requestKey(request.id));
  if (latest?.resourceId === resource.id && (latest.status === "ASSIGNED" || latest.status === "IN_PROGRESS")) {
    return "skipped";
  }

  // Cancelled, or matched to something else: give the units back.
  await updateRecord<Resource>(store, resourceKey(resource.id), (r) => releaseUnits(r, request.id));
  return "skipped";
}
