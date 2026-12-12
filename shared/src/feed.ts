import { createHash } from "node:crypto";
import { parseCoordinates } from "./geo";
import type { EmergencyRequest, RequestStatus, RequestType, Severity } from "./types";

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
  createdAt: string;
}

export function toFeedItem(r: EmergencyRequest): FeedItem {
  const point = parseCoordinates(r.location);
  return {
    ref: createHash("sha256").update(`feed:${r.id}`).digest("hex").slice(0, 16),
    type: r.type,
    severity: r.severity ?? "MEDIUM",
    status: r.status,
    area: point ? `near ${point.lat.toFixed(1)}, ${point.lng.toFixed(1)}` : r.location,
    createdAt: r.createdAt,
  };
}
