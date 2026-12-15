// Emails the two sides of an assignment: the provider when a request is given to their resource, the
// requester when the provider accepts it. It watches the store, so it covers automatic matching,
// manual matching and everything else, without the other services needing the mail key.
import {
  REQUEST_PREFIX,
  resourceKey,
  userKey,
  type EmergencyRequest,
  type KeyValueStore,
  type Resource,
  type UserRecord,
} from "@emergency/shared";
import type { NoticeMailer } from "./mailer";

const MAX_ATTEMPTS = 3;
const RETRY_AFTER_MS = 60_000;
const STARTED = "notice:started";
// Domains reserved for examples and tests never receive mail; sending there only bounces.
const UNDELIVERABLE = /(@|\.)(example|test|invalid|localhost)$|@example\.(com|org|net)$/i;

interface Marker {
  attempts: number;
  at: number;
  sent: boolean;
}

// Returns how many emails went out.
export async function sendNotices(store: KeyValueStore, mailer: NoticeMailer, appUrl: string, now = Date.now): Promise<number> {
  const due = (await store.list<EmergencyRequest>(REQUEST_PREFIX))
    .map((e) => e.value)
    .filter((r) => r.resourceId && (r.status === "ASSIGNED" || r.status === "IN_PROGRESS"))
    .map((request) => {
      // "accepted" once the provider said yes (the request then stays ASSIGNED until the admin starts it).
      const kind = request.status === "ASSIGNED" && !request.acceptedAt ? ("assigned" as const) : ("accepted" as const);
      return { request, kind, key: `notice:${kind}:${request.id}:${request.resourceId}` };
    });

  // The very first run does not mail about what happened before notifications existed.
  if (!(await store.get(STARTED))) {
    for (const { key } of due) await store.put(key, { attempts: 0, at: now(), sent: true } satisfies Marker);
    await store.put(STARTED, { at: now() });
    return 0;
  }

  let sent = 0;
  for (const { request, kind, key } of due) {
    const marker = await store.getWithVersion<Marker>(key);
    if (marker && (marker.value.sent || marker.value.attempts >= MAX_ATTEMPTS || now() - marker.value.at < RETRY_AFTER_MS)) continue;
    const userId = kind === "accepted" ? request.ownerId : (await store.get<Resource>(resourceKey(request.resourceId!)))?.providerId;
    const user = userId ? await store.get<UserRecord>(userKey(userId)) : undefined;
    if (!user || user.status !== "ACTIVE" || UNDELIVERABLE.test(user.email)) continue;
    // Claim it first, so that several copies of this service do not all send it.
    const claim: Marker = { attempts: (marker?.value.attempts ?? 0) + 1, at: now(), sent: false };
    if (!(await store.cas(key, marker?.version ?? null, claim))) continue;

    const what = `${request.type} x ${request.quantity ?? 1} (${(request.severity ?? "MEDIUM").toLowerCase()} severity) at ${request.location}`;
    const [subject, lead, page] =
      kind === "assigned"
        ? ["A request was assigned to you", `A request is waiting for your answer: ${what}.`, "/assignments"]
        : ["Your request was accepted", `A provider accepted your request: ${what}.`, "/requester"];
    try {
      await mailer.sendNotice({
        to: { email: user.email, name: user.name },
        subject,
        text: `${lead}\n\nSign in to see the details and contact information: ${appUrl}${page}`,
      });
      await store.put(key, { ...claim, sent: true });
      console.log(`"${kind}" email for request ${request.id} was accepted by the mail provider`);
      sent++;
    } catch (err) {
      console.error(`[auth] ERROR could not send the "${kind}" email for request ${request.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return sent;
}
