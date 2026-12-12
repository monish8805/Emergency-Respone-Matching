// A resource has `capacity` units. Each request it serves holds some of them (a claim) until it is
// completed, cancelled or declined; held units are never given to anyone else.
import type { Resource } from "./types";

export function claimsOf(r: Resource): Record<string, number> {
  // Records written before units were shared have one claim on the whole resource.
  return r.claims ?? (r.assignedRequestId ? { [r.assignedRequestId]: r.capacity ?? 1 } : {});
}

export const freeUnits = (r: Resource): number => (r.capacity ?? 1) - Object.values(claimsOf(r)).reduce((sum, n) => sum + n, 0);

// The resource with these claims. Its status follows from them: ASSIGNED when nothing is free,
// UNAVAILABLE only when the provider withdrew it.
export function withClaims(r: Resource, claims: Record<string, number>, withdrawn = r.status === "UNAVAILABLE"): Resource {
  const next: Resource = { ...r, claims, assignedRequestId: Object.keys(claims)[0] ?? null };
  next.available = freeUnits(next);
  next.status = withdrawn ? "UNAVAILABLE" : next.available > 0 ? "AVAILABLE" : "ASSIGNED";
  next.availability = next.status === "AVAILABLE";
  return next;
}

export const claimUnits = (r: Resource, requestId: string, units: number): Resource =>
  withClaims(r, { ...claimsOf(r), [requestId]: units });

// Returns the same object when the request holds nothing, so that nothing is written.
export function releaseUnits(r: Resource, requestId: string): Resource {
  if (!(requestId in claimsOf(r))) return r;
  const { [requestId]: _released, ...rest } = claimsOf(r);
  return withClaims(r, rest);
}
