// What the pages use: perform() for every change, useSaved() for every list.
import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionUser } from "../auth.server";
import { eraseAll, outbox, readCopy, saveCopy } from "./db";
import { flush, type Action, type FlushResult, type OutboxItem, type SendResult } from "./sync";

const POLL_MS = 3000;
const RETRY_MS = 5000;
const CHANGED = "outbox-changed";
const USER_KEY = "er_user";

// crypto.randomUUID() exists only on https and localhost; this also works on a LAN address.
export const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

export const isOffline = (error: unknown) => !navigator.onLine || error instanceof TypeError;

async function send(item: OutboxItem): Promise<SendResult> {
  const res = await fetch("/api/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: item.id, action: item.action }),
    signal: AbortSignal.timeout(20_000),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

// One sender at a time, also across tabs where the browser supports it.
let queue: Promise<unknown> = Promise.resolve();
function sendAll(userId: string): Promise<FlushResult> {
  const work = () => flush(outbox, userId, send);
  const locked = async (): Promise<FlushResult> => (navigator.locks ? await navigator.locks.request("er-outbox", work) : await work());
  const next = queue.then(locked);
  queue = next.catch(() => {});
  return next.finally(() => window.dispatchEvent(new Event(CHANGED)));
}

export type Performed = { state: "sent"; body: unknown } | { state: "queued" };

// Saves the action on the device first, then tries to send it. Throws when the server refuses it.
export async function perform(userId: string, action: Action): Promise<Performed> {
  const item: OutboxItem = { id: newId(), userId, action, createdAt: Date.now() };
  await outbox.put(item);
  const { sent, stopped } = await sendAll(userId);
  if (sent.has(item.id)) return { state: "sent", body: sent.get(item.id) };
  const left = (await outbox.list(userId)).find((i) => i.id === item.id);
  // Another tab may have sent it.
  if (!left) return { state: "sent", body: null };
  if (left.error) {
    await outbox.remove(item.id);
    window.dispatchEvent(new Event(CHANGED));
    throw new Error(left.error);
  }
  if (stopped === "sign-in") throw new Error("Your session has ended, please sign in again");
  return { state: "queued" };
}

export async function discard(id: string) {
  await outbox.remove(id);
  window.dispatchEvent(new Event(CHANGED));
}

// The actions still waiting, and the automatic retry: on load, when the network returns, and every few seconds.
export function useOutbox(userId: string) {
  const queryClient = useQueryClient();
  const [items, setItems] = useState<OutboxItem[]>([]);
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const read = () => void outbox.list(userId).then((all) => setItems(all.sort((a, b) => a.createdAt - b.createdAt)));
    const retry = async () => {
      setOnline(navigator.onLine);
      if (!navigator.onLine || !(await outbox.list(userId)).some((i) => !i.error)) return;
      const { sent } = await sendAll(userId);
      if (sent.size > 0) await queryClient.invalidateQueries();
    };
    read();
    void retry();
    const timer = setInterval(retry, RETRY_MS);
    window.addEventListener(CHANGED, read);
    window.addEventListener("online", retry);
    window.addEventListener("offline", retry);
    return () => {
      clearInterval(timer);
      window.removeEventListener(CHANGED, read);
      window.removeEventListener("online", retry);
      window.removeEventListener("offline", retry);
    };
  }, [userId, queryClient]);
  return { items, online };
}

// A list that keeps working offline: every successful load is stored, and shown when the server cannot be reached.
export function useSaved<T>(userId: string, key: readonly unknown[], load: () => Promise<T>) {
  const name = `${userId}:${JSON.stringify(key)}`;
  const query = useQuery({
    queryKey: [...key, userId],
    queryFn: async (): Promise<{ data: T; savedAt: number | null }> => {
      try {
        const data = await load();
        void saveCopy(name, data);
        return { data, savedAt: null };
      } catch (error) {
        const copy = isOffline(error) ? await readCopy<T>(name) : undefined;
        if (copy) return { data: copy.data, savedAt: copy.at };
        throw error;
      }
    },
    refetchInterval: POLL_MS,
    retry: false,
  });
  return { data: query.data?.data, savedAt: query.data?.savedAt ?? null, error: query.error, isPending: query.isPending };
}

// The signed-in user as last seen, for moving between pages while offline. Holds no token.
export function rememberUser(user: SessionUser) {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}
export function rememberedUser(): SessionUser | null {
  try {
    return JSON.parse(localStorage.getItem(USER_KEY) ?? "null") as SessionUser | null;
  } catch {
    return null;
  }
}

// Erases everything this user left on the device.
export async function eraseLocalData() {
  localStorage.removeItem(USER_KEY);
  await eraseAll();
  if ("caches" in window) await Promise.all((await caches.keys()).map((k) => caches.delete(k)));
}

// Installs the service worker and hands it what is needed to open these pages without a network.
export async function prepareOffline(pages: string[]) {
  if (!("serviceWorker" in navigator)) return; // only on https and localhost
  await navigator.serviceWorker.register("/sw.js");
  const worker = (await navigator.serviceWorker.ready).active;
  const loaded = performance.getEntriesByType("resource").map((e) => e.name);
  const linked = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"],link[rel="modulepreload"]')].map((l) => l.href);
  const assets = [...loaded, ...linked].filter((u) => new URL(u).pathname.startsWith("/assets/"));
  worker?.postMessage({ type: "cache", urls: [...new Set([...pages, ...assets])] });
}
