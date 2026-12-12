// Sends the saved actions in the order they were made. No browser APIs here, so it is unit tested
// (test/sync.test.ts).

export type Action =
  | { kind: "createRequest"; body: Record<string, unknown> }
  | { kind: "registerResource"; body: Record<string, unknown> }
  | { kind: "requestStatus"; id: string; status: string }
  | { kind: "resourceStatus"; id: string; status: string }
  | { kind: "answer"; requestId: string; resourceId: string; answer: "accept" | "reject" }
  | { kind: "match"; id: string }
  | { kind: "assign"; requestId: string; resourceId: string };

export interface OutboxItem {
  // Also the Idempotency-Key of a create, so sending it twice never creates two records.
  id: string;
  userId: string;
  action: Action;
  createdAt: number;
  // Set when the server refused it for good. It is kept, and shown, until the user discards it.
  error?: string;
}

export interface Outbox {
  list(userId: string): Promise<OutboxItem[]>;
  put(item: OutboxItem): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface SendResult {
  status: number;
  body: unknown;
}

export interface FlushResult {
  // Server answers of the actions that went through, by item id.
  sent: Map<string, unknown>;
  // Why sending stopped before the end, if it did.
  stopped: "offline" | "sign-in" | "busy" | null;
}

export async function flush(outbox: Outbox, userId: string, send: (item: OutboxItem) => Promise<SendResult>): Promise<FlushResult> {
  const sent = new Map<string, unknown>();
  const items = (await outbox.list(userId)).sort((a, b) => a.createdAt - b.createdAt);
  for (const item of items) {
    if (item.error) continue;
    let result: SendResult;
    try {
      result = await send(item);
    } catch {
      return { sent, stopped: "offline" };
    }
    if (result.status >= 200 && result.status < 300) {
      sent.set(item.id, result.body);
      await outbox.remove(item.id);
    } else if (result.status === 401) {
      return { sent, stopped: "sign-in" };
    } else if (result.status === 429 || result.status >= 500) {
      // Try again later; stop here so that actions are never applied out of order.
      return { sent, stopped: "busy" };
    } else {
      const message = (result.body as { error?: string } | null)?.error ?? `request failed (${result.status})`;
      await outbox.put({ ...item, error: message });
    }
  }
  return { sent, stopped: null };
}
