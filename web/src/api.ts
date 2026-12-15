import { createServerFn } from "@tanstack/react-start";

// The category (slug) of a request or resource. The list is managed by the administrator: see Category.
export type ResourceType = string;

export const REQUEST_STATUSES = ["PENDING", "ASSIGNED", "IN_PROGRESS", "COMPLETED", "CANCELLED"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

// What a request may be changed to by hand. Keep in sync with REQUEST_TRANSITIONS in
// shared/src/transitions.ts (the API enforces it; this only decides what the dropdown offers).
const REQUEST_NEXT: Record<RequestStatus, readonly RequestStatus[]> = {
  PENDING: ["CANCELLED"],
  ASSIGNED: ["IN_PROGRESS", "COMPLETED", "CANCELLED"],
  IN_PROGRESS: ["COMPLETED", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
};

// The delivery can only be started once the provider has accepted the match; cancelling is always possible.
export const nextStatuses = (r: { status: RequestStatus; acceptedAt?: string }): readonly RequestStatus[] =>
  r.status === "ASSIGNED" && !r.acceptedAt ? ["CANCELLED"] : REQUEST_NEXT[r.status];

export const RESOURCE_STATUSES = ["AVAILABLE", "ASSIGNED", "UNAVAILABLE"] as const;
export type ResourceStatus = (typeof RESOURCE_STATUSES)[number];

export const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface EmergencyRequest {
  id: string;
  type: ResourceType;
  location: string;
  place?: string;
  details: string;
  status: RequestStatus;
  resourceId: string | null;
  severity?: Severity;
  // Set when the provider accepted. The request stays ASSIGNED until the admin starts and finishes the delivery.
  acceptedAt?: string;
  quantity?: number;
  peopleAffected?: number | null;
  requestedQuantity?: number;
  splitFrom?: string;
  distanceKm?: number | null;
  createdAt: string;
  // The other side of a current assignment; absent otherwise.
  contact?: { name: string; phone: string | null; email: string } | null;
}

export interface Resource {
  id: string;
  type: ResourceType;
  location: string;
  place?: string;
  availability: boolean;
  status: ResourceStatus;
  assignedRequestId?: string | null;
  capacity?: number;
  // Units not held by any request.
  available?: number;
  // Set when this change sent the request that was using the resource back to PENDING.
  releasedRequestId?: string;
}

// Turns the API's error body into a readable message, including which fields were invalid.
function describeError(data: unknown, status: number): string {
  const body = data as { error?: string; details?: { fieldErrors?: Record<string, string[] | undefined> } };
  const fields = Object.entries(body.details?.fieldErrors ?? {})
    .filter(([, messages]) => messages?.length)
    .map(([field, messages]) => `${field}: ${messages!.join(", ")}`);
  const base = body.error ?? `request failed (${status})`;
  return fields.length ? `${base} (${fields.join("; ")})` : base;
}

// Server functions run on the Start server, which calls the request service with the signed-in
// user's access token (read from an HttpOnly cookie, see auth.server.ts). The browser never talks to
// the backend directly and never holds a token, so no CORS is needed.
async function call<T>(path: string, method = "GET", body?: unknown, service: "api" | "auth" = "api"): Promise<T> {
  const { apiUrl, authUrl, authedFetch, assertSameOrigin } = await import("./auth.server");
  if (method !== "GET") assertSameOrigin();
  let res: Response;
  try {
    res = await authedFetch(`${service === "auth" ? authUrl() : apiUrl()}${path}`, {
      method,
      headers: body !== undefined ? { "content-type": "application/json" } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err instanceof Error && err.name !== "TypeError") throw err; // "Not signed in" and similar
    throw new Error("The service is unreachable");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(describeError(data, res.status));
  return data as T;
}

export interface SystemStatus {
  requestService: string;
  rabbitmq: "up" | "down" | "unknown";
  coordinator: {
    reachable: boolean | null;
    ok?: boolean;
    error?: string;
    nodes?: Array<{ id: string; shard: number; status: "up" | "syncing" | "down" }>;
    shards?: Array<{ shard: number; live: number; total: number; quorum?: number }>;
    leader?: boolean;
  };
}

export const getSystem = createServerFn({ method: "GET" }).handler(() => call<SystemStatus>("/system"));

export const PAGE_SIZE = 25;

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
  total: number;
}

const EMPTY_PAGE = { items: [], nextCursor: null, total: 0 } as const;

// An administrator sees every request, a requester their own (a provider uses listAssignments). The
// backend enforces this too: the choice here only avoids asking for something the caller may not have.
export const listRequests = createServerFn({ method: "GET" })
  .validator((d: { cursor?: string }) => d)
  .handler(async ({ data }): Promise<Page<EmergencyRequest>> => {
    const { requireUser } = await import("./auth.server");
    const user = await requireUser();
    if (user.role === "RESOURCE_PROVIDER") return { ...EMPTY_PAGE, items: [] };
    const base = user.role === "ADMIN" ? "/requests" : "/requests/mine";
    return call<Page<EmergencyRequest>>(`${base}?limit=${PAGE_SIZE}${data.cursor ? `&cursor=${encodeURIComponent(data.cursor)}` : ""}`);
  });

// An administrator sees every resource, a provider their own.
export const listResources = createServerFn({ method: "GET" })
  .validator((d: { cursor?: string }) => d)
  .handler(async ({ data }): Promise<Page<Resource>> => {
    const { requireUser } = await import("./auth.server");
    const user = await requireUser();
    if (user.role === "REQUESTER") return { ...EMPTY_PAGE, items: [] };
    return call<Page<Resource>>(`/resources?limit=${PAGE_SIZE}${data.cursor ? `&cursor=${encodeURIComponent(data.cursor)}` : ""}`);
  });

export const listAssignments = createServerFn({ method: "GET" }).handler(() =>
  call<{ items: EmergencyRequest[] }>("/assignments/mine"),
);

export interface FeedItem {
  ref: string;
  type: ResourceType;
  severity: Severity;
  status: RequestStatus;
  area: string;
  areaName?: string;
  createdAt: string;
}

export const listFeed = createServerFn({ method: "GET" })
  .validator((d: { type?: string; severity?: string; status?: string; cursor?: string }) => d)
  .handler(({ data }) => {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
    for (const [key, value] of Object.entries(data)) if (value) query.set(key, value);
    return call<Page<FeedItem>>(`/feed?${query}`);
  });

export interface ResourceFeedItem {
  ref: string;
  type: string;
  area: string;
  areaName?: string;
}

// Free resources for the public map: type and approximate area only.
export const listResourceFeed = createServerFn({ method: "GET" }).handler(() => call<{ items: ResourceFeedItem[]; total: number }>("/feed/resources"));

export interface Stats {
  requests: { total: number; byStatus: Record<string, number>; byType: Record<string, number> };
  resources: {
    total: number;
    byStatus: Record<string, number>;
    byType: Record<string, number>;
    units: { free: number; total: number };
  };
}

export const getStats = createServerFn({ method: "GET" }).handler(() => call<Stats>("/stats"));

// A removed category (active: false) is not offered for anything new, but still names the records that used it.
export interface Category {
  slug: string;
  label: string;
  description?: string;
  active: boolean;
  createdAt: string;
  retiredAt?: string;
}

export const listCategories = createServerFn({ method: "GET" }).handler(() => call<{ items: Category[] }>("/categories"));

export const addCategory = createServerFn({ method: "POST" })
  .validator((d: { label: string; description?: string }) => d)
  .handler(({ data }) => call<Category>("/categories", "POST", data));

// Delete hides the category from new requests and resources and keeps the history. `permanent` erases a
// deleted category that nothing ever used.
export const removeCategory = createServerFn({ method: "POST" })
  .validator((d: { slug: string; permanent?: boolean }) => d)
  .handler(({ data }) =>
    call<Category | { slug: string; erased: true }>(`/categories/${encodeURIComponent(data.slug)}${data.permanent ? "?permanent=true" : ""}`, "DELETE"),
  );

export interface Account {
  id: string;
  email: string;
  phone?: string;
  name: string;
  role: "ADMIN" | "REQUESTER" | "RESOURCE_PROVIDER";
  status: "UNVERIFIED" | "ACTIVE" | "SUSPENDED";
}

export const listUsers = createServerFn({ method: "GET" }).handler(() =>
  call<Page<Account>>("/admin/users?limit=200", "GET", undefined, "auth"),
);

export const setUserStatus = createServerFn({ method: "POST" })
  .validator((d: { id: string; status: "ACTIVE" | "SUSPENDED" }) => d)
  .handler(({ data }) =>
    call<{ user: Account }>(`/admin/users/${encodeURIComponent(data.id)}/status`, "PUT", { status: data.status }, "auth"),
  );

export interface Cluster {
  coordinators: Array<{ name: string; reachable: boolean; leader: boolean; epoch: number | null }>;
  shards: Array<{
    shard: number;
    live: number;
    total: number;
    quorum: number;
    primary?: string | null;
    stored: { requests: number; resources: number; users: number } | null;
    nodes: Array<{ id: string; status: "up" | "syncing" | "down" }>;
  }>;
  queues: { waiting: number; retry: number; dead: number; consumers: number } | null;
}

export const getCluster = createServerFn({ method: "GET" }).handler(() => call<Cluster>("/cluster"));
