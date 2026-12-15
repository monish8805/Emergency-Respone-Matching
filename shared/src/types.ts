// The category of a request or resource: the slug of a category an administrator manages (see
// categories.ts). The five below are only the categories created on first start.
export const DEFAULT_CATEGORY_SLUGS = ["water", "food", "medicine", "transportation", "shelter"] as const;
export type RequestType = string;

export const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const REQUEST_STATUSES = ["PENDING", "ASSIGNED", "IN_PROGRESS", "COMPLETED", "CANCELLED"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const RESOURCE_STATUSES = ["AVAILABLE", "ASSIGNED", "UNAVAILABLE"] as const;
export type ResourceStatus = (typeof RESOURCE_STATUSES)[number];

export interface EmergencyRequest {
  id: string;
  type: RequestType;
  location: string;
  // Readable name of the location, when it was chosen on a map. Display only.
  place?: string;
  details: string;
  status: RequestStatus;
  resourceId: string | null;
  // Distance to the assigned resource, when both locations were coordinates.
  distanceKm?: number | null;
  createdAt: string;
  // The fields below were added with accounts and priority matching. Records written before then
  // do not have them, so every reader treats a missing value as the default noted here.
  // Who created the request (REQUESTER user id). Missing: only an ADMIN can modify it.
  ownerId?: string | null;
  // Set when the provider accepted the match. The request stays ASSIGNED until the administrator starts
  // the delivery (IN_PROGRESS) and finishes it (COMPLETED); the provider never changes those stages.
  // Cleared whenever the request goes back to PENDING.
  acceptedAt?: string;
  severity?: Severity; // missing = MEDIUM
  quantity?: number; // units needed, missing = 1
  peopleAffected?: number | null;
  // Set when a request was split because no resource could cover it (see split.ts): what was first
  // asked for, the part still to be created, and the request this one was split from.
  requestedQuantity?: number;
  remainder?: { id: string; quantity: number };
  splitFrom?: string;
  // Resources a provider turned down for this request; the matcher never offers them again.
  declinedResourceIds?: string[];
  // When each of those was declined (resource id -> time). A decline stops counting after a day, see match.ts.
  declinedAt?: Record<string, string>;
}

export interface Resource {
  id: string;
  type: RequestType;
  location: string;
  place?: string;
  availability: boolean;
  status: ResourceStatus;
  // Units held by each request (see units.ts).
  claims?: Record<string, number>;
  // One of the requests holding units, or null. Kept for records and callers that predate claims.
  assignedRequestId?: string | null;
  // The RESOURCE_PROVIDER user who registered it. Missing: only an ADMIN can modify it.
  providerId?: string | null;
  // Units this resource can supply (missing = 1) and how many are still free.
  capacity?: number;
  available?: number;
}

export interface NodeConfig {
  id: string;
  shard: number;
  url: string;
}
