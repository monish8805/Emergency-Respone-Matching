import { describe, expect, it } from "vitest";
import request from "supertest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStorageApp } from "../src/app";

const put = (app: ReturnType<typeof createStorageApp>["app"], key: string, body: unknown, version: number) =>
  request(app).put(`/internal/data/${key}`).set("x-version", String(version)).send(body as object);

describe("storage node", () => {
  it("stores and returns a value with its version", async () => {
    const { app } = createStorageApp("s0-primary", 0);
    await put(app, "request:1", { status: "PENDING" }, 5).expect(200);
    const res = await request(app).get("/internal/data/request:1").expect(200);
    expect(res.body).toEqual({ status: "PENDING" });
    expect(res.headers["x-version"]).toBe("5");
  });

  it("returns 404 for a missing key", async () => {
    const { app } = createStorageApp("s0-primary", 0);
    await request(app).get("/internal/data/nope").expect(404);
  });

  it("rejects writes without a version", async () => {
    const { app } = createStorageApp("s0-primary", 0);
    await request(app).put("/internal/data/a").send({ v: 1 }).expect(400);
  });

  it("ignores a write that is older than what it already holds", async () => {
    const { app } = createStorageApp("s0-primary", 0);
    await put(app, "a", { v: "new" }, 10).expect(200);
    const stale = await put(app, "a", { v: "old" }, 3).expect(200);
    expect(stale.body.applied).toBe(false);
    const res = await request(app).get("/internal/data/a");
    expect(res.body).toEqual({ v: "new" });
  });

  it("deletes by writing a tombstone that older writes cannot undo", async () => {
    const { app } = createStorageApp("s0-primary", 0);
    await put(app, "a", { v: 1 }, 5).expect(200);
    await request(app).delete("/internal/data/a").expect(400);
    const del = await request(app).delete("/internal/data/a").set("x-version", "6").expect(200);
    expect(del.body.applied).toBe(true);
    expect((await request(app).get("/internal/data/a")).body).toEqual({ __deleted: true });
    const stale = await put(app, "a", { v: "old" }, 5).expect(200);
    expect(stale.body.applied).toBe(false);
  });

  it("dumps all entries with versions for recovery sync", async () => {
    const { app } = createStorageApp("s0-primary", 0);
    await put(app, "a", { v: 1 }, 7);
    const res = await request(app).get("/internal/dump").expect(200);
    expect(res.body).toEqual([["a", { v: 1 }, 7]]);
  });

  it("dumps only the keys with a given prefix", async () => {
    const { app } = createStorageApp("s0-primary", 0);
    await put(app, "resource:water:1", { v: 1 }, 1);
    await put(app, "resource:food:2", { v: 2 }, 2);
    await put(app, "request:3", { v: 3 }, 3);
    const water = await request(app).get("/internal/dump").query({ prefix: "resource:water:" }).expect(200);
    expect(water.body).toEqual([["resource:water:1", { v: 1 }, 1]]);
    const resources = await request(app).get("/internal/dump").query({ prefix: "resource:" }).expect(200);
    expect(resources.body).toHaveLength(2);
    expect((await request(app).get("/internal/dump").expect(200)).body).toHaveLength(3);
  });

  it("keeps data across a restart when a data file is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "storage-"));
    try {
      const dataFile = join(dir, "node.json");
      const first = createStorageApp("n", 0, { dataFile });
      await put(first.app, "k", { v: 42 }, 9).expect(200);

      const second = createStorageApp("n", 0, { dataFile }); // simulates the process restarting
      const res = await request(second.app).get("/internal/data/k").expect(200);
      expect(res.body).toEqual({ v: 42 });
      expect(res.headers["x-version"]).toBe("9");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("storage node fencing epochs", () => {
  it("accepts a claimed epoch only if it is higher than any before", async () => {
    const { app } = createStorageApp("s0-a", 0);
    expect((await request(app).post("/internal/epoch").send({ epoch: 3 }).expect(200)).body).toEqual({ accepted: true, epoch: 3 });
    expect((await request(app).post("/internal/epoch").send({ epoch: 3 }).expect(200)).body).toEqual({ accepted: false, epoch: 3 });
    expect((await request(app).post("/internal/epoch").send({ epoch: 2 }).expect(200)).body).toEqual({ accepted: false, epoch: 3 });
    await request(app).post("/internal/epoch").send({ epoch: "x" }).expect(400);
  });

  it("refuses calls from an older epoch and adopts a newer one", async () => {
    const { app, epoch } = createStorageApp("s0-a", 0);
    await put(app, "k", { v: 1 }, 1).set("x-epoch", "5").expect(200);
    expect(epoch()).toBe(5);

    const stale = await put(app, "k", { v: "old leader" }, 2).set("x-epoch", "4").expect(409);
    expect(stale.headers["x-stale-epoch"]).toBe("5");
    await request(app).get("/internal/data/k").set("x-epoch", "4").expect(409);
    expect((await request(app).get("/internal/data/k").expect(200)).body).toEqual({ v: 1 });
  });

  it("remembers its epoch across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "storage-epoch-"));
    try {
      const first = createStorageApp("s0-a", 0, { dataFile: join(dir, "s0-a.json") });
      await request(first.app).post("/internal/epoch").send({ epoch: 9 }).expect(200);
      const restarted = createStorageApp("s0-a", 0, { dataFile: join(dir, "s0-a.json") });
      expect(restarted.epoch()).toBe(9);
      await put(restarted.app, "k", { v: 1 }, 1).set("x-epoch", "8").expect(409);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
