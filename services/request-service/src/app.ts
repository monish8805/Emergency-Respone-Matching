import express from "express";
import { randomUUID } from "node:crypto";
import {
  AuthError,
  assertCan,
  authErrorHandler,
  authenticate,
  can,
  canRespondToAssignment,
  canSetRequestStatus,
  principalOf,
  type TokenVerifier,
  createRequestSchema,
  registerResourceSchema,
  requestKey,
  requestStatusSchema,
  resourceKey,
  newResourceId,
  resourceStatusSchema,
  REQUEST_PREFIX,
  RESOURCE_PREFIX,
  InvalidTransitionError,
  StoreUnavailableError,
  UpdateConflictError,
  InvalidCursorError,
  IDEMPOTENCY_KEY,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  idFromIdempotencyKey,
  paginate,
  parseCoordinates,
  resourcePrefix,
  httpErrorMessage,
  logRequests,
  toFeedItem,
  toResourceFeedItem,
  byPriority,
  claimsOf,
  freeUnits,
  releaseUnits,
  withClaims,
  userKey,
  type UserRecord,
  REQUEST_STATUSES,
  RESOURCE_STATUSES,
  SEVERITIES,
  canTransition,
  providerAccepted,
  AwaitingProviderError,
  REQUEST_TRANSITIONS,
  updateRecord,
  MAX_CATEGORIES,
  categoryKey,
  createCategorySchema,
  ensureDefaultCategories,
  listCategories,
  slugFromLabel,
  type Category,
  type EmergencyRequest,
  type KeyValueStore,
  type Resource,
} from "@emergency/shared";
import type { ZodError } from "zod";

export interface RequestAppDeps {
  store: KeyValueStore;
  // Verifies the access token of every call. There is no unauthenticated way in except / and /health.
  verify: TokenVerifier;
  publishMatch: (requestId: string) => Promise<void>;
  // Optional probes used by GET /system. When absent the component is reported as "unknown".
  checkRabbit?: () => Promise<boolean>;
  coordinatorHealth?: () => Promise<unknown>;
  // Optional: the live view of coordinators, shards and queues (GET /cluster).
  cluster?: () => Promise<unknown>;
  // Optional list of allowed zone names (case-insensitive). When set, a location must be valid
  // coordinates or one of these zones, so typos like "asdf" are refused instead of stored.
  zones?: string[];
}

const BODY_LIMIT = "100kb";

export function createRequestApp({ store, verify, publishMatch, checkRabbit, coordinatorHealth, cluster, zones }: RequestAppDeps) {
  const app = express();
  app.disable("x-powered-by");
  app.use(logRequests("request"));
  app.use(express.json({ limit: BODY_LIMIT }));

  const invalid = (res: express.Response, error: ZodError) =>
    res.status(400).json({ error: "invalid request", details: error.flatten() });

  const allowedZones = zones && zones.length > 0 ? new Set(zones.map((z) => z.trim().toLowerCase())) : null;
  const unknownZone = (location: string) =>
    allowedZones !== null && !parseCoordinates(location) && !allowedZones.has(location.trim().toLowerCase());
  const rejectZone = (res: express.Response) =>
    res.status(400).json({
      error: "invalid request",
      details: { fieldErrors: { location: [`unknown zone, use coordinates or one of: ${[...(zones ?? [])].join(", ")}`] } },
    });

  // Reads the optional Idempotency-Key header. Returns undefined when absent, null after replying 400.
  const idempotencyKey = (req: express.Request, res: express.Response): string | undefined | null => {
    const raw = req.header("idempotency-key");
    if (raw === undefined) return undefined;
    if (!IDEMPOTENCY_KEY.test(raw)) {
      res.status(400).json({ error: "Idempotency-Key must be 8-100 characters: letters, digits, _ or -" });
      return null;
    }
    return raw;
  };

  // ?limit= and ?cursor= for the list endpoints. Replies 400 and returns null when they are invalid.
  const pageParams = (req: express.Request, res: express.Response) => {
    const rawLimit = req.query.limit;
    const limit = rawLimit === undefined ? DEFAULT_PAGE_SIZE : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      res.status(400).json({ error: `limit must be a whole number from 1 to ${MAX_PAGE_SIZE}` });
      return null;
    }
    const cursor = typeof req.query.cursor === "string" && req.query.cursor ? req.query.cursor : undefined;
    return { limit, cursor };
  };

  app.get("/", (_req, res) =>
    res.json({ service: "request-service", health: "/health", system: "/system", docs: "see README" }),
  );
  // Liveness: the process is up. Does not depend on other services. Public, like "/".
  app.get("/health", (_req, res) => res.json({ ok: true }));

  // Everything below needs a valid access token. Each route then checks what THIS caller may do
  // (shared/src/auth/policy.ts); nothing here compares roles or owners itself.
  app.use(authenticate(verify));

  // The resource assigned to a request, which decides what a provider may see or do with it.
  const assignedResourceOf = (request: EmergencyRequest) =>
    request.resourceId ? store.get<Resource>(resourceKey(request.resourceId)) : Promise.resolve(undefined);

  // Name, phone and email of the other side. Given out only for a request that is ASSIGNED or
  // IN_PROGRESS: to its owner (the provider) and to that provider (the owner).
  async function contactOf(userId: string | null | undefined) {
    const user = userId ? await store.get<UserRecord>(userKey(userId)) : undefined;
    return user ? { name: user.name, phone: user.phone ?? null, email: user.email } : null;
  }
  const isMatched = (r: EmergencyRequest) => r.status === "ASSIGNED" || r.status === "IN_PROGRESS";

  // The five starting categories are created on first use (create-only writes, so replicas can race safely).
  let seeded: Promise<void> | undefined;
  const seedCategories = () => (seeded ??= ensureDefaultCategories(store).catch((err) => ((seeded = undefined), Promise.reject(err))));
  const allCategories = async () => (await seedCategories(), listCategories(store));
  // Why a NEW request or resource may not use this category, or null when it may. Removed categories
  // stay valid for everything that already exists (history, matching, status changes): only creating is blocked.
  const categoryProblem = async (slug: string): Promise<string | null> => {
    await seedCategories();
    const category = await store.get<Category>(categoryKey(slug));
    if (!category) return `category "${slug}" does not exist`;
    return category.active ? null : `category "${category.label}" is no longer available`;
  };
  const rejectCategory = (res: express.Response, problem: string) =>
    res.status(400).json({ error: "invalid request", details: { fieldErrors: { type: [problem] } } });

  app.get("/categories", async (_req, res) => {
    assertCan(res, "category:read");
    res.json({ items: await allCategories() });
  });

  // Adds a category, or brings a removed one back.
  app.post("/categories", async (req, res) => {
    const principal = assertCan(res, "category:manage");
    const parsed = createCategorySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const slug = slugFromLabel(parsed.data.label);
    if (!slug) {
      return res.status(400).json({
        error: "invalid request",
        details: { fieldErrors: { label: ["use 2 to 30 letters or digits, starting with a letter"] } },
      });
    }
    const existing = await allCategories();
    const current = existing.find((c) => c.slug === slug);
    if (current?.active) return res.status(409).json({ error: `category "${current.label}" already exists` });
    if (!current && existing.length >= MAX_CATEGORIES) {
      return res.status(400).json({ error: `at most ${MAX_CATEGORIES} categories` });
    }
    const category: Category = {
      slug,
      label: parsed.data.label,
      ...(parsed.data.description ? { description: parsed.data.description } : {}),
      active: true,
      createdAt: current?.createdAt ?? new Date().toISOString(),
      createdBy: current?.createdBy ?? principal.sub,
    };
    if (current) {
      await updateRecord<Category>(store, categoryKey(slug), () => category); // restore
      return res.json(category);
    }
    if (!(await store.cas(categoryKey(slug), null, category))) {
      return res.status(409).json({ error: "that category was just added, reload the list" });
    }
    res.status(201).json(category);
  });

  // "Delete" only retires the category: nothing that used it is touched, it just stops being offered.
  // With ?permanent=true a category that is already deleted AND was never used is erased for good; one
  // with any request or resource keeps its record, because that history needs its name.
  app.delete("/categories/:slug", async (req, res) => {
    assertCan(res, "category:manage");
    await seedCategories();
    if (req.query.permanent === "true") {
      const current = await store.get<Category>(categoryKey(req.params.slug));
      if (!current) return res.status(404).json({ error: "category not found" });
      if (current.active) return res.status(409).json({ error: "delete the category first, then it can be erased" });
      const used =
        (await store.list<EmergencyRequest>(REQUEST_PREFIX)).some((e) => e.value.type === current.slug) ||
        (await store.list<Resource>(resourcePrefix(current.slug))).length > 0;
      if (used) return res.status(409).json({ error: "requests or resources still use this category, so it is kept for their history" });
      await store.delete(categoryKey(current.slug));
      return res.json({ slug: current.slug, erased: true });
    }
    const updated = await updateRecord<Category>(store, categoryKey(req.params.slug), (c) =>
      c.active ? { ...c, active: false, retiredAt: new Date().toISOString() } : c,
    );
    if (!updated) return res.status(404).json({ error: "category not found" });
    res.json(updated);
  });

  app.post("/requests", async (req, res) => {
    const principal = assertCan(res, "request:create");
    const parsed = createRequestSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    if (unknownZone(parsed.data.location)) return rejectZone(res);
    const key = idempotencyKey(req, res);
    if (key === null) return;
    // A retry of a request that was already stored is answered even if its category has been removed since.
    const problem = await categoryProblem(parsed.data.type);
    if (problem && !(key && (await store.get(requestKey(idFromIdempotencyKey(key, principal.sub)))))) {
      return rejectCategory(res, problem);
    }

    const record: EmergencyRequest = {
      // With an Idempotency-Key the id comes from the key (scoped to the caller, so one user's key
      // can never address another user's record), so a retry targets the same record.
      id: key ? idFromIdempotencyKey(key, principal.sub) : randomUUID(),
      ...parsed.data,
      peopleAffected: parsed.data.peopleAffected ?? null,
      status: "PENDING",
      resourceId: null,
      createdAt: new Date().toISOString(),
      ownerId: principal.sub,
      declinedResourceIds: [],
    };
    // Create-only: succeeds only if the record does not exist yet.
    let replay = false;
    if (!(await store.cas(requestKey(record.id), null, record))) {
      const existing = await store.get<EmergencyRequest>(requestKey(record.id));
      if (
        !existing ||
        existing.type !== record.type ||
        existing.location !== record.location ||
        existing.details !== record.details ||
        (existing.severity ?? "MEDIUM") !== record.severity ||
        (existing.requestedQuantity ?? existing.quantity ?? 1) !== record.quantity
      ) {
        return res.status(409).json({ error: "Idempotency-Key was already used for a different request" });
      }
      // A retry of a request that was stored (even if the first attempt was answered 503).
      // Return it as it is now; queue matching again only if it is still waiting.
      if (existing.status !== "PENDING") return res.set("idempotent-replay", "true").status(200).json(existing);
      replay = true;
      Object.assign(record, existing);
    }
    try {
      await publishMatch(record.id);
    } catch (err) {
      // The request is safely stored as PENDING. The matching service re-queues stuck
      // PENDING requests, so it is matched once RabbitMQ is back. Tell the caller.
      console.error(`could not queue request ${record.id}, the sweeper will retry: ${String(err)}`);
      res.set("x-match-queued", "false");
    }
    if (replay) res.set("idempotent-replay", "true");
    res.status(replay ? 200 : 201).json(record);
  });

  // Every request in full: administrators only. Everyone else uses /requests/mine or the public feed.
  app.get("/requests", async (req, res) => {
    assertCan(res, "request:list-all");
    const page = pageParams(req, res);
    if (!page) return;
    const entries = await store.list<EmergencyRequest>(REQUEST_PREFIX);
    // Newest first; the id breaks ties so the order (and every cursor) is stable.
    const requests = entries
      .map((e) => e.value)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    res.json(paginate(requests, (r) => r.id, page.cursor, page.limit));
  });

  // The caller's own requests, newest first.
  app.get("/requests/mine", async (req, res) => {
    const principal = assertCan(res, "request:list-own");
    const page = pageParams(req, res);
    if (!page) return;
    const entries = await store.list<EmergencyRequest>(REQUEST_PREFIX);
    const mine = entries
      .map((e) => e.value)
      .filter((r) => r.ownerId === principal.sub)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const result = paginate(mine, (r) => r.id, page.cursor, page.limit);
    const items = await Promise.all(
      result.items.map(async (r) => {
        if (!isMatched(r)) return r;
        const resource = await assignedResourceOf(r);
        return { ...r, contact: await contactOf(resource?.providerId) };
      }),
    );
    res.json({ ...result, items });
  });

  // The public view of everybody's requests, newest first (see shared/src/feed.ts). Without a status
  // filter only requests still waiting for a resource (PENDING) are listed.
  // Ask for another status to see those, or status=ALL for every request.
  app.get("/feed", async (req, res) => {
    assertCan(res, "feed:read");
    const page = pageParams(req, res);
    if (!page) return;
    // Removed categories are still valid filters: their requests are part of the history.
    const filters = { type: (await allCategories()).map((c) => c.slug), severity: SEVERITIES, status: [...REQUEST_STATUSES, "ALL"] } as const;
    for (const [name, allowed] of Object.entries(filters)) {
      const value = req.query[name];
      if (value !== undefined && !(allowed as readonly unknown[]).includes(value)) {
        return res.status(400).json({ error: `${name} must be one of: ${allowed.join(", ")}` });
      }
    }
    const { type, severity, status } = req.query;
    const items = (await store.list<EmergencyRequest>(REQUEST_PREFIX))
      .map((e) => toFeedItem(e.value))
      .filter((r) => status === "ALL" || r.status === (status ?? "PENDING"))
      .filter((r) => (!type || r.type === type) && (!severity || r.severity === severity))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.ref.localeCompare(a.ref));
    res.json(paginate(items, (r) => `${r.createdAt}|${r.ref}`, page.cursor, page.limit));
  });

  // Free resources for the public map: type and approximate area only (see shared/src/feed.ts).
  app.get("/feed/resources", async (_req, res) => {
    assertCan(res, "feed:read");
    const items = (await store.list<Resource>(RESOURCE_PREFIX))
      .filter((e) => e.value.status === "AVAILABLE")
      .map((e) => toResourceFeedItem(e.value))
      .slice(0, 200);
    res.json({ items, total: items.length });
  });

  // The requests currently assigned to the calling provider's resources.
  app.get("/assignments/mine", async (_req, res) => {
    const principal = assertCan(res, "resource:list-own");
    const mine = new Set(
      (await store.list<Resource>(RESOURCE_PREFIX)).filter((e) => e.value.providerId === principal.sub).map((e) => e.value.id),
    );
    const items = (await store.list<EmergencyRequest>(REQUEST_PREFIX))
      .map((e) => e.value)
      .filter((r) => r.resourceId && mine.has(r.resourceId) && isMatched(r))
      .sort(byPriority());
    res.json({ items: await Promise.all(items.map(async (r) => ({ ...r, contact: await contactOf(r.ownerId) }))) });
  });

  // Totals for the dashboards. An administrator counts everything; a requester their own requests; a
  // provider their own resources and the requests those resources were given to. Numbers only.
  app.get("/stats", async (_req, res) => {
    const principal = principalOf(res);
    const all = can(principal, "admin:stats");
    if (!all && !can(principal, "request:list-own") && !can(principal, "resource:list-own")) {
      throw new AuthError(403, "you are not allowed to do this", "forbidden");
    }
    const resources = (await store.list<Resource>(RESOURCE_PREFIX))
      .map((e) => e.value)
      .filter((r) => all || r.providerId === principal.sub);
    const mine = new Set(resources.map((r) => r.id));
    const requests = (await store.list<EmergencyRequest>(REQUEST_PREFIX))
      .map((e) => e.value)
      .filter((r) => all || r.ownerId === principal.sub || (!!r.resourceId && mine.has(r.resourceId)));
    const count = <T,>(items: T[], keys: readonly string[], of: (item: T) => string) =>
      Object.fromEntries(keys.map((k) => [k, items.filter((i) => of(i) === k).length]));
    // Every category (removed ones too) plus any type found in the data, so history is always counted.
    const typeKeys = [...new Set([...(await allCategories()).map((c) => c.slug), ...requests.map((r) => r.type), ...resources.map((r) => r.type)])];
    res.json({
      requests: {
        total: requests.length,
        byStatus: count(requests, REQUEST_STATUSES, (r) => r.status),
        byType: count(requests, typeKeys, (r) => r.type),
      },
      resources: {
        total: resources.length,
        byStatus: count(resources, RESOURCE_STATUSES, (r) => r.status),
        byType: count(resources, typeKeys, (r) => r.type),
        units: {
          free: resources.reduce((sum, r) => sum + (r.status === "UNAVAILABLE" ? 0 : freeUnits(r)), 0),
          total: resources.reduce((sum, r) => sum + (r.capacity ?? 1), 0),
        },
      },
    });
  });

  app.get("/requests/:id", async (req, res) => {
    const record = await store.get<EmergencyRequest>(requestKey(req.params.id));
    if (!record) return res.status(404).json({ error: "request not found" });
    const principal = principalOf(res);
    const assignedResource = principal.role === "RESOURCE_PROVIDER" ? await assignedResourceOf(record) : undefined;
    assertCan(res, "request:read", { request: record, assignedResource });
    res.json(record);
  });

  app.put("/requests/:id/status", async (req, res) => {
    const principal = principalOf(res);
    const parsed = requestStatusSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const current = await store.get<EmergencyRequest>(requestKey(req.params.id));
    if (!current) return res.status(404).json({ error: "request not found" });
    const assigned = principal.role === "RESOURCE_PROVIDER" ? await assignedResourceOf(current) : undefined;
    if (!canSetRequestStatus(principal, current, assigned, parsed.data.status)) {
      throw new AuthError(403, "you are not allowed to do this", "forbidden");
    }
    if (principal.role === "RESOURCE_PROVIDER" && current.status === "ASSIGNED") {
      return res.status(409).json({ error: "accept the assignment before completing it" });
    }
    const updated = await updateRecord<EmergencyRequest>(store, requestKey(req.params.id), (r) => {
      if (r.status === parsed.data.status) return r;
      // Checked against the exact record that is being replaced, so it cannot race with the matcher
      // (or with a reassignment): the permission above is re-validated against this same record.
      if (!canSetRequestStatus(principal, r, assigned, parsed.data.status)) {
        throw new AuthError(403, "you are not allowed to do this", "forbidden");
      }
      if (!canTransition(r.status, parsed.data.status)) throw new InvalidTransitionError(r.status, parsed.data.status);
      // The delivery can only be started or finished once the provider has said yes.
      if (r.status === "ASSIGNED" && !r.acceptedAt && (parsed.data.status === "IN_PROGRESS" || parsed.data.status === "COMPLETED")) {
        throw new AwaitingProviderError();
      }
      return { ...r, status: parsed.data.status };
    });
    if (!updated) return res.status(404).json({ error: "request not found" });

    // A finished or cancelled request gives its resource back.
    if ((updated.status === "CANCELLED" || updated.status === "COMPLETED") && updated.resourceId) {
      await updateRecord<Resource>(store, resourceKey(updated.resourceId), (r) => releaseUnits(r, updated.id));
    }
    res.json(updated);
  });

  app.post("/resources", async (req, res) => {
    const principal = assertCan(res, "resource:register");
    const parsed = registerResourceSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    if (unknownZone(parsed.data.location)) return rejectZone(res);
    const key = idempotencyKey(req, res);
    if (key === null) return;
    const problem = await categoryProblem(parsed.data.type);
    if (
      problem &&
      !(key && (await store.get(resourceKey(newResourceId(parsed.data.type, idFromIdempotencyKey(key, principal.sub))))))
    ) {
      return rejectCategory(res, problem);
    }
    const { availability, ...rest } = parsed.data;
    const record: Resource = {
      id: newResourceId(rest.type, key ? idFromIdempotencyKey(key, principal.sub) : randomUUID()),
      ...rest,
      availability,
      status: availability ? "AVAILABLE" : "UNAVAILABLE",
      assignedRequestId: null,
      claims: {},
      providerId: principal.sub,
      available: rest.capacity,
    };
    if (!(await store.cas(resourceKey(record.id), null, record))) {
      const existing = await store.get<Resource>(resourceKey(record.id));
      if (!existing || existing.type !== record.type || existing.location !== record.location) {
        return res.status(409).json({ error: "Idempotency-Key was already used for a different resource" });
      }
      return res.set("idempotent-replay", "true").status(200).json(existing);
    }
    res.status(201).json(record);
  });

  // Administrators see every resource; a provider sees only their own; requesters have no access.
  app.get("/resources", async (req, res) => {
    const principal = principalOf(res);
    if (!can(principal, "resource:list-all") && !can(principal, "resource:list-own")) {
      throw new AuthError(403, "you are not allowed to do this", "forbidden");
    }
    const page = pageParams(req, res);
    if (!page) return;
    // ?type=water lists only that type: the storage nodes filter by key prefix themselves.
    const type = req.query.type;
    if (type !== undefined) {
      const slugs = (await allCategories()).map((c) => c.slug);
      if (typeof type !== "string" || !slugs.includes(type)) {
        return res.status(400).json({ error: `type must be one of: ${slugs.join(", ")}` });
      }
    }
    const entries = await store.list<Resource>(type === undefined ? RESOURCE_PREFIX : resourcePrefix(type as string));
    const resources = entries
      .map((e) => e.value)
      .filter((r) => can(principal, "resource:list-all") || r.providerId === principal.sub)
      .sort((a, b) => a.id.localeCompare(b.id));
    res.json(paginate(resources, (r) => r.id, page.cursor, page.limit));
  });

  // Sends the request that was using `resourceId` back to PENDING. A request that is still PENDING is
  // rewritten unchanged on purpose: that makes an in-flight match of it fail its compare-and-set.
  // Returns true when the request is now waiting because of this.
  async function releaseRequest(requestId: string, resourceId: string): Promise<boolean> {
    let released = false;
    await updateRecord<EmergencyRequest>(store, requestKey(requestId), (r) => {
      if (r.resourceId === resourceId && (r.status === "ASSIGNED" || r.status === "IN_PROGRESS")) {
        released = true;
        return { ...r, status: "PENDING", resourceId: null, distanceKm: null, acceptedAt: undefined };
      }
      return r.status === "PENDING" ? { ...r } : r;
    });
    return released;
  }

  app.put("/resources/:id/status", async (req, res) => {
    const parsed = resourceStatusSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const current = await store.get<Resource>(resourceKey(req.params.id));
    if (!current) return res.status(404).json({ error: "resource not found" });
    const principal = assertCan(res, "resource:update", { resource: current });
    // ASSIGNED follows from the units held; by hand a resource can only be offered or withdrawn.
    if (parsed.data.status === "ASSIGNED") {
      return res.status(400).json({ error: "a resource becomes ASSIGNED only by matching" });
    }

    // Withdrawing sends every request using the resource back to PENDING first. Offering it (again)
    // leaves them alone: units that are held stay held.
    // Order matters: if we crash between the two steps the requests are PENDING and the units are
    // still held for them, which the matcher completes safely instead of handing them out twice.
    // The write of the resource is compare-and-set against the version the decision was made on, so a
    // match that happens in the meantime is seen (and undone) on the next attempt.
    const withdraw = parsed.data.status === "UNAVAILABLE";
    const released = new Set<string>();
    const releaseAll = async (owners: string[]) => {
      for (const owner of owners) if (await releaseRequest(owner, current.id)) released.add(owner);
    };
    let updated: Resource | undefined;
    for (let attempt = 0; attempt < 10 && !updated; attempt++) {
      const latest = await store.getWithVersion<Resource>(resourceKey(current.id));
      if (!latest) return res.status(404).json({ error: "resource not found" });
      const owners = withdraw ? Object.keys(claimsOf(latest.value)) : [];
      await releaseAll(owners);
      const next = withClaims(latest.value, withdraw ? {} : claimsOf(latest.value), withdraw);
      if (!(await store.cas(resourceKey(current.id), latest.version, next))) continue;
      updated = next;
      // A matcher may have been finishing one of these assignments while the resource was written.
      await releaseAll(owners);
    }
    if (!updated) throw new UpdateConflictError("the resource kept changing");

    // Look for another resource right away. If queueing fails, the matcher's sweeper picks it up.
    for (const requestId of released) {
      await publishMatch(requestId).catch((err) =>
        console.error(`could not re-queue request ${requestId}, the sweeper will retry: ${String(err)}`),
      );
    }
    const [releasedRequestId] = released;
    res.json(releasedRequestId ? { ...updated, releasedRequestId } : updated);
  });

  // A provider answers the match the system proposed (request ASSIGNED) for one of their resources.
  // Accepting starts the work (IN_PROGRESS). Declining sends the request back to PENDING and the
  // matcher never offers that resource for it again, then looks for another one.
  async function loadAssignment(req: express.Request, res: express.Response, { alreadyAcceptedIsFine = false } = {}) {
    const request = await store.get<EmergencyRequest>(requestKey(String(req.params.requestId)));
    if (!request) return { error: res.status(404).json({ error: "request not found" }) };
    const resource = await assignedResourceOf(request);
    const principal = principalOf(res);
    // Accepting twice (a double tap, an offline retry) is harmless: the second one just returns the request.
    if (
      alreadyAcceptedIsFine &&
      providerAccepted(request) &&
      resource &&
      request.resourceId === resource.id &&
      principal.role === "RESOURCE_PROVIDER" &&
      resource.providerId === principal.sub
    ) {
      return { request, resource };
    }
    if (!canRespondToAssignment(principal, request, resource)) {
      // Not theirs, or not awaiting an answer: say which, once they are known to be the provider.
      if (resource && principal.role === "RESOURCE_PROVIDER" && resource.providerId === principal.sub && (request.status !== "ASSIGNED" || request.acceptedAt)) {
        return { error: res.status(409).json({ error: "this request is not awaiting an answer", status: request.status }) };
      }
      throw new AuthError(403, "you are not allowed to do this", "forbidden");
    }
    return { request, resource: resource! };
  }

  // Optional body { resourceId }: which assignment is being answered. A late answer (sent after being
  // offline) then cannot act on a newer assignment of the same request.
  const answeredResource = (req: express.Request): string | undefined =>
    typeof req.body?.resourceId === "string" ? req.body.resourceId : undefined;
  const otherAssignment = (res: express.Response) => res.status(409).json({ error: "this assignment has changed since you saw it" });

  app.post("/assignments/:requestId/accept", async (req, res) => {
    const found = await loadAssignment(req, res, { alreadyAcceptedIsFine: true });
    if (!found.request) return;
    const { request, resource } = found;
    if (answeredResource(req) && answeredResource(req) !== resource.id) return otherAssignment(res);
    const updated = await updateRecord<EmergencyRequest>(store, requestKey(request.id), (r) => {
      if (r.resourceId === resource.id && providerAccepted(r)) return r; // already accepted
      if (r.status !== "ASSIGNED" || r.resourceId !== resource.id) throw new InvalidTransitionError(r.status, "ASSIGNED");
      // Accepting does not start the delivery: the request stays ASSIGNED until the administrator moves it on.
      return { ...r, acceptedAt: new Date().toISOString() };
    });
    res.json(updated);
  });

  app.post("/assignments/:requestId/reject", async (req, res) => {
    // Declining twice (an offline retry) is harmless: the second call just returns the request.
    const declined = answeredResource(req);
    if (declined) {
      const principal = principalOf(res);
      const request = await store.get<EmergencyRequest>(requestKey(req.params.requestId));
      const resource = await store.get<Resource>(resourceKey(declined));
      if (request?.declinedResourceIds?.includes(declined) && resource && principal.role === "RESOURCE_PROVIDER" && resource.providerId === principal.sub) {
        return res.json(request);
      }
    }
    const found = await loadAssignment(req, res);
    if (!found.request) return;
    const { request, resource } = found;
    if (declined && declined !== resource.id) return otherAssignment(res);
    // The request goes first, then the resource: if we crash in between, the matcher sees a resource
    // still claimed for a request that declined it, and releases it (matching-service/src/worker.ts).
    const updated = await updateRecord<EmergencyRequest>(store, requestKey(request.id), (r) => {
      if (r.status !== "ASSIGNED" || r.resourceId !== resource.id) throw new InvalidTransitionError(r.status, "PENDING");
      return {
        ...r,
        status: "PENDING",
        resourceId: null,
        distanceKm: null,
        acceptedAt: undefined,
        declinedResourceIds: [...new Set([...(r.declinedResourceIds ?? []), resource.id])],
        declinedAt: { ...(r.declinedAt ?? {}), [resource.id]: new Date().toISOString() },
      };
    });
    await updateRecord<Resource>(store, resourceKey(resource.id), (r) => releaseUnits(r, request.id));
    await publishMatch(request.id).catch((err) =>
      console.error(`could not re-queue request ${request.id}, the sweeper will retry: ${String(err)}`),
    );
    res.json(updated);
  });

  app.post("/match/:requestId", async (req, res) => {
    const record = await store.get<EmergencyRequest>(requestKey(req.params.requestId));
    if (!record) return res.status(404).json({ error: "request not found" });
    assertCan(res, "request:match", { request: record });
    if (record.status !== "PENDING") {
      return res.status(409).json({ error: "request is not pending", status: record.status });
    }
    try {
      await publishMatch(record.id);
    } catch (err) {
      console.error(`could not queue match for ${record.id}: ${String(err)}`);
      return res.status(503).json({ error: "message queue unavailable" });
    }
    res.json({ requestId: record.id, queued: true });
  });

  // Overall picture for the admin dashboard: this service, RabbitMQ, the coordinators and every
  // storage node. Administrators only: it describes the internals of the cluster.
  app.get("/cluster", async (_req, res) => {
    assertCan(res, "admin:system");
    if (!cluster) return res.status(404).json({ error: "not available" });
    res.json(await cluster());
  });

  app.get("/system", async (_req, res) => {
    assertCan(res, "admin:system");
    const [rabbit, coordinator] = await Promise.all([
      checkRabbit ? checkRabbit().catch(() => false) : Promise.resolve(undefined),
      coordinatorHealth
        ? coordinatorHealth().then(
            (h) => ({ reachable: true, ...(h as object) }),
            (e) => ({ reachable: false, error: String(e) }),
          )
        : Promise.resolve(undefined),
    ]);
    res.json({
      requestService: "up",
      rabbitmq: rabbit === undefined ? "unknown" : rabbit ? "up" : "down",
      coordinator: coordinator ?? { reachable: null },
    });
  });

  app.use(authErrorHandler());
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof StoreUnavailableError) {
      console.error(String(err));
      return res.status(503).json({ error: "storage unavailable" });
    }
    if (err instanceof InvalidTransitionError) {
      return res.status(409).json({
        error: err.message,
        from: err.from,
        to: err.to,
        allowed: REQUEST_TRANSITIONS[err.from],
      });
    }
    if (err instanceof AwaitingProviderError) return res.status(409).json({ error: err.message });
    if (err instanceof UpdateConflictError) {
      return res.status(409).json({ error: "too many concurrent changes, try again" });
    }
    if (err instanceof InvalidCursorError) return res.status(400).json({ error: "invalid cursor" });
    const status = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 500;
    if (status === 500) console.error(err);
    res.status(status).json({ error: httpErrorMessage(status, BODY_LIMIT) });
  });

  return app;
}
