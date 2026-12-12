import type { EmergencyRequest, RequestStatus, Resource } from "../types";
import type { Principal } from "./roles";

// The one place that decides who may do what. Routes call these functions and never compare roles
// or owners themselves, so the rules can be read, tested and changed in a single file.
//
// Authorization is checked on the backend for every call. The UI only hides buttons for comfort.

export type Action =
  | "request:create"
  | "request:list-all"
  | "request:list-own"
  | "request:read"
  | "request:match"
  | "request:assign"
  | "resource:register"
  | "resource:list-all"
  | "resource:list-own"
  | "resource:update"
  | "feed:read"
  | "admin:system"
  | "admin:users"
  | "admin:stats";

// Facts about the thing being accessed. A request is read together with the resource assigned to it.
export interface Target {
  request?: EmergencyRequest;
  resource?: Resource;
  // The resource currently assigned to `request`, when there is one.
  assignedResource?: Resource | null;
}

const isAdmin = (p: Principal) => p.role === "ADMIN";
// A record without an owner (created before accounts existed) belongs to nobody: only an admin may touch it.
const owns = (p: Principal, ownerId: string | null | undefined) => ownerId != null && ownerId === p.sub;

export function can(p: Principal, action: Action, target: Target = {}): boolean {
  const { request, resource, assignedResource } = target;
  switch (action) {
    case "request:create":
      return p.role === "REQUESTER";
    case "request:list-all":
    case "request:assign": // choosing the resource by hand
    case "resource:list-all":
    case "admin:system":
    case "admin:users":
    case "admin:stats":
      return isAdmin(p);
    case "request:list-own":
      return p.role === "REQUESTER";
    case "resource:list-own":
    case "resource:register":
      return p.role === "RESOURCE_PROVIDER";
    case "feed:read":
      return true; // every signed-in role; the feed only ever returns the public view
    case "request:read":
      if (!request) return false;
      return (
        isAdmin(p) ||
        (p.role === "REQUESTER" && owns(p, request.ownerId)) ||
        // A provider sees the full request only while their own resource is assigned to it.
        (p.role === "RESOURCE_PROVIDER" && !!assignedResource && request.resourceId === assignedResource.id && owns(p, assignedResource.providerId))
      );
    case "request:match":
      return !!request && (isAdmin(p) || (p.role === "REQUESTER" && owns(p, request.ownerId)));
    case "resource:update":
      return !!resource && (isAdmin(p) || (p.role === "RESOURCE_PROVIDER" && owns(p, resource.providerId)));
  }
}

// May this caller request this status change? Who may ask is decided here; whether the lifecycle
// allows the move (e.g. COMPLETED -> PENDING) is decided separately, so an allowed caller making an
// illegal move gets 409 and a caller with no right to it gets 403.
//   ADMIN      any status
//   REQUESTER  only cancel their own request
//   PROVIDER   only complete a request that is assigned to one of their resources
// (A provider accepts or declines an assignment through canRespondToAssignment, not through this.)
export function canSetRequestStatus(
  p: Principal,
  request: EmergencyRequest,
  assignedResource: Resource | null | undefined,
  to: RequestStatus,
): boolean {
  if (isAdmin(p)) return true;
  if (p.role === "REQUESTER") return owns(p, request.ownerId) && to === "CANCELLED";
  if (p.role === "RESOURCE_PROVIDER") {
    return (
      to === "COMPLETED" &&
      !!assignedResource &&
      request.resourceId === assignedResource.id &&
      owns(p, assignedResource.providerId)
    );
  }
  return false;
}

// A provider answers a provisional match (request ASSIGNED) for their own resource.
export function canRespondToAssignment(p: Principal, request: EmergencyRequest, resource: Resource | null | undefined): boolean {
  return (
    p.role === "RESOURCE_PROVIDER" &&
    request.status === "ASSIGNED" &&
    !!resource &&
    request.resourceId === resource.id &&
    owns(p, resource.providerId)
  );
}
