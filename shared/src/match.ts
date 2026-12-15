import { distanceKm, parseCoordinates } from "./geo";
import { freeUnits } from "./units";
import type { EmergencyRequest, Resource, Severity } from "./types";

// How close a resource must be to a request when both are given as coordinates.
// The more severe the request, the further away help is looked for.
export const RADIUS_KM: Record<Severity, number> = { LOW: 50, MEDIUM: 100, HIGH: 150, CRITICAL: 200 };
export const radiusFor = (request: EmergencyRequest): number => RADIUS_KM[request.severity ?? "MEDIUM"];

// A provider's "no" is not forever: after this long the same resource may be offered to the same request
// again (it may be free, or the provider's situation may have changed). Default 24 hours; the matching
// service can shorten it with DECLINE_RETRY_HOURS, for example for a demo.
export function declineRetryMs(): number {
  const hours = Number(process.env.DECLINE_RETRY_HOURS);
  return (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3_600_000;
}

// True while a provider's decline still counts. A decline made before the time was recorded counts from
// the day the request was made.
export function isDeclined(request: EmergencyRequest, resourceId: string, now: number = Date.now()): boolean {
  if (!request.declinedResourceIds?.includes(resourceId)) return false;
  const since = Date.parse(request.declinedAt?.[resourceId] ?? request.createdAt);
  return !Number.isFinite(since) || now - since < declineRetryMs();
}

export interface RankedMatch {
  resource: Resource;
  // Distance in km when both locations are coordinates, null when they matched by zone name.
  distanceKm: number | null;
}

// How well one location fits another:
//  - both are coordinates: within radiusKm, and the distance is returned
//  - otherwise: the same text (case-insensitive, trimmed), e.g. "Zone A" and "zone a"
// Returns undefined when they do not match. A zone name never matches coordinates.
function locationFit(wanted: string, offered: string, radiusKm: number): { distanceKm: number | null } | undefined {
  const a = parseCoordinates(wanted);
  const b = parseCoordinates(offered);
  if (a && b) {
    const d = distanceKm(a, b);
    return d <= radiusKm ? { distanceKm: Math.round(d * 100) / 100 } : undefined;
  }
  if (a || b) return undefined;
  return wanted.trim().toLowerCase() === offered.trim().toLowerCase() ? { distanceKm: null } : undefined;
}

// Every resource that could serve the request, nearest first (zone matches follow in list order).
// The matcher tries them in order, so losing a claim race on one falls through to the next.
export function rankMatches(
  request: EmergencyRequest,
  resources: Resource[],
  radiusKm: number = radiusFor(request),
  now: number = Date.now(),
): RankedMatch[] {
  const ranked: RankedMatch[] = [];
  for (const resource of resources) {
    if (!resource.availability || resource.status !== "AVAILABLE" || resource.type !== request.type) continue;
    if (freeUnits(resource) < (request.quantity ?? 1)) continue;
    // A provider turned this resource down for this request: not offered again until the decline expires.
    if (isDeclined(request, resource.id, now)) continue;
    const fit = locationFit(request.location, resource.location, radiusKm);
    if (fit) ranked.push({ resource, distanceKm: fit.distanceKm });
  }
  return ranked.sort((x, y) => (x.distanceKm ?? 0) - (y.distanceKm ?? 0) || x.resource.id.localeCompare(y.resource.id));
}

// Distance for an assignment chosen by hand, which may be any distance apart. null unless both are coordinates.
export function distanceBetween(a: string, b: string): number | null {
  return locationFit(a, b, Infinity)?.distanceKm ?? null;
}

// The resource to take units from: the nearest one that covers the whole request, otherwise the one
// with the most free units (nearest first among equals), which covers part of it.
export function chooseResource(request: EmergencyRequest, resources: Resource[], radiusKm?: number, now?: number): Resource | undefined {
  const whole = rankMatches(request, resources, radiusKm, now)[0];
  if (whole) return whole.resource;
  return rankMatches({ ...request, quantity: 1 }, resources, radiusKm, now).sort((a, b) => freeUnits(b.resource) - freeUnits(a.resource))[0]
    ?.resource;
}

export function findMatches(request: EmergencyRequest, resources: Resource[], radiusKm?: number): Resource[] {
  return rankMatches(request, resources, radiusKm).map((m) => m.resource);
}

export function findMatch(request: EmergencyRequest, resources: Resource[], radiusKm?: number): Resource | undefined {
  return findMatches(request, resources, radiusKm)[0];
}
