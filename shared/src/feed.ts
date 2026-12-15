import { createHash } from "node:crypto";
import { parseCoordinates } from "./geo";
import type { EmergencyRequest, RequestStatus, RequestType, Resource, Severity } from "./types";

// What every signed-in user may see of anybody's request. It is built field by field (never by
// removing fields), so something added to a request later is private until it is added here.
export interface FeedItem {
  // Identifies the row without revealing the request's id.
  ref: string;
  type: RequestType;
  severity: Severity;
  status: RequestStatus;
  // Coordinates rounded to one decimal (about 11 km). A zone name is shown as typed.
  area: string;
  // A general name for the area (city or zone level, never the street), when the place is known.
  areaName?: string;
  createdAt: string;
}

// "Uppal, Ward 7 Chilka Nagar, Greater Hyderabad Municipal Corporation East Zone, Hyderabad, Telangana, 500039, India"
// becomes "Greater Hyderabad Municipal Corporation East Zone, Hyderabad, Telangana": the last three parts
// without the postcode and country, so the street, the building and the neighbourhood are never public.
export function coarseArea(place: string | undefined): string | null {
  if (!place) return null;
  const parts = place
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p && !/^\d{4,}$/.test(p));
  parts.pop(); // the country
  return parts.length >= 3 ? parts.slice(-3).join(", ") : null;
}

export function toFeedItem(r: EmergencyRequest): FeedItem {
  const point = parseCoordinates(r.location);
  return {
    ref: createHash("sha256").update(`feed:${r.id}`).digest("hex").slice(0, 16),
    type: r.type,
    severity: r.severity ?? "MEDIUM",
    status: r.status,
    area: point ? `near ${point.lat.toFixed(1)}, ${point.lng.toFixed(1)}` : r.location,
    ...(coarseArea(r.place) ? { areaName: coarseArea(r.place) as string } : {}),
    createdAt: r.createdAt,
  };
}

// The same for a free resource: only its type and the approximate area, never who offers it, its
// capacity or its exact position.
export interface ResourceFeedItem {
  ref: string;
  type: RequestType;
  area: string;
  areaName?: string;
}

export function toResourceFeedItem(r: Resource): ResourceFeedItem {
  const point = parseCoordinates(r.location);
  return {
    ref: createHash("sha256").update(`feed:${r.id}`).digest("hex").slice(0, 16),
    type: r.type,
    area: point ? `near ${point.lat.toFixed(1)}, ${point.lng.toFixed(1)}` : r.location,
    ...(coarseArea(r.place) ? { areaName: coarseArea(r.place) as string } : {}),
  };
}
