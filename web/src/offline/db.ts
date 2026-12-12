// The browser's local database: the last lists that were loaded, and the actions not yet sent.
// Both belong to one signed-in user and are erased on sign-out.
import type { Outbox, OutboxItem } from "./sync";

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  return (opening ??= new Promise((resolve, reject) => {
    const req = indexedDB.open("emergency-response", 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("cache");
      req.result.createObjectStore("outbox", { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

async function run<T>(name: "cache" | "outbox", mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const tx = (await open()).transaction(name, mode);
  const req = work(tx.objectStore(name));
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = tx.onerror = () => reject(tx.error);
  });
}

export interface Saved<T> {
  data: T;
  at: number;
}

export const saveCopy = <T>(key: string, data: T) => run("cache", "readwrite", (s) => s.put({ data, at: Date.now() }, key));
export const readCopy = <T>(key: string) => run<Saved<T> | undefined>("cache", "readonly", (s) => s.get(key));

export const outbox: Outbox = {
  list: async (userId) => (await run<OutboxItem[]>("outbox", "readonly", (s) => s.getAll())).filter((i) => i.userId === userId),
  put: async (item) => void (await run("outbox", "readwrite", (s) => s.put(item))),
  remove: async (id) => void (await run("outbox", "readwrite", (s) => s.delete(id))),
};

export async function eraseAll(): Promise<void> {
  await run("cache", "readwrite", (s) => s.clear());
  await run("outbox", "readwrite", (s) => s.clear());
}
