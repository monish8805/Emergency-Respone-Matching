import { describe, expect, it } from "vitest";
import { flush, type Outbox, type OutboxItem } from "../src/offline/sync";

function outbox(...ids: string[]) {
  const items = new Map<string, OutboxItem>(
    ids.map((id, n) => [id, { id, userId: "u1", action: { kind: "match", id }, createdAt: n }]),
  );
  const store: Outbox = {
    list: async (userId) => [...items.values()].filter((i) => i.userId === userId).reverse(),
    put: async (item) => void items.set(item.id, item),
    remove: async (id) => void items.delete(id),
  };
  return { items, store };
}
const answer = (statuses: Record<string, number>, order: string[] = []) => async (item: OutboxItem) => {
  order.push(item.id);
  return { status: statuses[item.id] ?? 200, body: { error: "nope" } };
};

describe("flush", () => {
  it("sends oldest first and removes what was accepted", async () => {
    const { items, store } = outbox("a", "b");
    const order: string[] = [];
    const result = await flush(store, "u1", answer({}, order));
    expect(order).toEqual(["a", "b"]);
    expect([...result.sent.keys()]).toEqual(["a", "b"]);
    expect(items.size).toBe(0);
  });

  it("keeps a refused action with its reason and carries on, without sending it again", async () => {
    const { items, store } = outbox("a", "b");
    await flush(store, "u1", answer({ a: 409 }));
    expect(items.get("a")?.error).toBe("nope");
    expect(items.has("b")).toBe(false);
    const order: string[] = [];
    await flush(store, "u1", answer({}, order));
    expect(order).toEqual([]);
  });

  it.each([
    [401, "sign-in"],
    [429, "busy"],
    [503, "busy"],
  ])("stops and keeps everything on %i", async (status, stopped) => {
    const { items, store } = outbox("a", "b");
    expect((await flush(store, "u1", answer({ a: status }))).stopped).toBe(stopped);
    expect(items.size).toBe(2);
  });

  it("stops when the network is down", async () => {
    const { items, store } = outbox("a");
    const result = await flush(store, "u1", async () => {
      throw new TypeError("fetch failed");
    });
    expect(result.stopped).toBe("offline");
    expect(items.size).toBe(1);
  });

  it("never sends another user's actions", async () => {
    const { items, store } = outbox("a");
    await flush(store, "u2", answer({}));
    expect(items.size).toBe(1);
  });
});
