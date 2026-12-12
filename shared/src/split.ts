// A request that no single resource can cover takes what is free and keeps waiting for the rest.
// It becomes two requests: the original, reduced to what it got, and a new PENDING one for the
// remainder. Each part then has its own resource, provider and lifecycle.
import { randomUUID } from "node:crypto";
import { requestKey } from "./keys";
import type { KeyValueStore } from "./store";
import type { EmergencyRequest } from "./types";

// The request as it is written when `units` are granted to it. The remainder is noted on it in the
// same write, so that it cannot be lost if the service stops before creating it.
export function grantUnits(request: EmergencyRequest, units: number): EmergencyRequest {
  const wanted = request.quantity ?? 1;
  if (units >= wanted) return request;
  return {
    ...request,
    quantity: units,
    requestedQuantity: request.requestedQuantity ?? wanted,
    remainder: { id: randomUUID(), quantity: wanted - units },
  };
}

// Creates the remainder noted on a request, once. Returns its id when it was created now.
export async function createRemainder(store: KeyValueStore, parent: EmergencyRequest): Promise<string | null> {
  if (!parent.remainder) return null;
  const { id, quantity } = parent.remainder;
  const { remainder: _noted, ...rest } = parent;
  const part: EmergencyRequest = {
    ...rest,
    id,
    quantity,
    requestedQuantity: quantity,
    splitFrom: parent.id,
    // Waiting time counts from when help was first asked for (createdAt is kept).
    status: "PENDING",
    resourceId: null,
    distanceKm: null,
  };
  return (await store.cas(requestKey(id), null, part)) ? id : null;
}
