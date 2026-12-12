import { describe, expect, it } from "vitest";
import { BullyElector, type BullyTransport, type CoordinatorMessage, type Peer } from "../src/bully";

// A simulated cluster: coordinators exchange messages through direct calls, a coordinator can be
// "crashed" (it stops answering and sending), the clock is manual, and the epoch store behaves like
// the storage nodes (an epoch is granted only if higher than every earlier one).

function cluster(ids: string[]) {
  let time = 0;
  const now = () => time;
  const peers: Peer[] = ids.map((id) => ({ id, url: `mem://${id}` }));
  const alive = new Set(ids);
  const electors = new Map<string, BullyElector>();
  let storedEpoch = 0;
  let storageReachable = true;

  const transportFor = (self: string): BullyTransport => ({
    async election(peer, from) {
      if (!alive.has(self) || !alive.has(peer.id)) throw new Error("unreachable");
      return electors.get(peer.id)!.handleElection(from);
    },
    async coordinator(peer, message: CoordinatorMessage) {
      if (!alive.has(self) || !alive.has(peer.id)) throw new Error("unreachable");
      electors.get(peer.id)!.handleCoordinator(message);
    },
  });

  for (const id of ids) {
    electors.set(
      id,
      new BullyElector({
        id,
        peers,
        transport: transportFor(id),
        claimEpoch: async (atLeast) => {
          if (!storageReachable) return null;
          storedEpoch = Math.max(storedEpoch + 1, atLeast);
          return storedEpoch;
        },
        heartbeatMs: 1000,
        leaderTimeoutMs: 3000,
        victoryWaitMs: 3000,
        now,
        log: () => {},
      }),
    );
  }

  const settle = () => new Promise((r) => setTimeout(r, 5));
  return {
    get: (id: string) => electors.get(id)!,
    leaders: () => ids.filter((id) => alive.has(id) && electors.get(id)!.isLeader()),
    crash: (id: string) => alive.delete(id),
    revive: (id: string) => alive.add(id),
    setStorage: (ok: boolean) => (storageReachable = ok),
    // Advance the clock in heartbeat steps, letting every alive coordinator tick.
    async run(ms: number) {
      for (let t = 0; t < ms; t += 1000) {
        time += 1000;
        for (const id of ids) if (alive.has(id)) electors.get(id)!.tick();
        await settle();
        await settle();
      }
    },
    async startAll() {
      await Promise.all(ids.map((id) => electors.get(id)!.startElection()));
      await settle();
    },
  };
}

describe("Bully leader election", () => {
  it("elects the highest-priority coordinator and everyone agrees", async () => {
    const c = cluster(["c1", "c2", "c3"]);
    await c.startAll();
    await c.run(2000);
    expect(c.leaders()).toEqual(["c3"]);
    expect(c.get("c1").status().leader).toBe("c3");
    expect(c.get("c2").status().leader).toBe("c3");
  });

  it("the next highest takes over when the leader crashes", async () => {
    const c = cluster(["c1", "c2", "c3"]);
    await c.startAll();
    await c.run(2000);
    const firstEpoch = c.get("c3").currentEpoch()!;

    c.crash("c3");
    await c.run(6000);
    expect(c.leaders()).toEqual(["c2"]);
    expect(c.get("c1").status().leader).toBe("c2");
    // A new leader always gets a higher fencing epoch than the one before.
    expect(c.get("c2").currentEpoch()!).toBeGreaterThan(firstEpoch);
  });

  it("a follower asked to run an election while it still remembers the dead leader wins at the first try", async () => {
    const c = cluster(["c1", "c2", "c3"]);
    await c.startAll();
    await c.run(2000);
    const before = c.get("c3").currentEpoch()!;
    c.crash("c3");
    // c1 notices first and asks c2, which has not yet timed out on c3.
    expect(c.get("c2").status().leader).toBe("c3");
    await c.get("c1").startElection();
    await new Promise((r) => setTimeout(r, 10));
    expect(c.leaders()).toEqual(["c2"]);
    expect(c.get("c2").currentEpoch()).toBe(before + 1);
  });

  it("a recovered higher coordinator bullies its way back to leadership", async () => {
    const c = cluster(["c1", "c2", "c3"]);
    await c.startAll();
    await c.run(2000);
    c.crash("c3");
    await c.run(6000);
    expect(c.leaders()).toEqual(["c2"]);

    c.revive("c3");
    await c.get("c3").startElection(); // a coordinator starts an election when it boots
    await c.run(2000);
    expect(c.leaders()).toEqual(["c3"]);
    expect(c.get("c2").isLeader()).toBe(false);
  });

  it("the last coordinator standing leads", async () => {
    const c = cluster(["c1", "c2", "c3"]);
    await c.startAll();
    await c.run(2000);
    c.crash("c3");
    c.crash("c2");
    await c.run(8000);
    expect(c.leaders()).toEqual(["c1"]);
  });

  it("does not lead without a fencing epoch, and wins once storage is reachable", async () => {
    const c = cluster(["c1", "c2"]);
    c.setStorage(false);
    await c.startAll();
    await c.run(3000);
    expect(c.leaders()).toEqual([]);

    c.setStorage(true);
    await c.run(2000);
    expect(c.leaders()).toEqual(["c2"]);
  });

  it("a fenced-off leader steps down at once", async () => {
    const changes: boolean[] = [];
    const elector = new BullyElector({
      id: "solo",
      peers: [{ id: "solo", url: "mem://solo" }],
      transport: { election: async () => false, coordinator: async () => {} },
      claimEpoch: async (n) => n,
      onChange: (l) => changes.push(l),
      log: () => {},
    });
    await elector.startElection();
    expect(elector.isLeader()).toBe(true);
    expect(elector.currentEpoch()).toBe(1);

    elector.stepDown(7);
    expect(elector.isLeader()).toBe(false);
    expect(elector.currentEpoch()).toBeUndefined();
    expect(changes).toEqual([true, false]);

    // Re-elected, it claims above the epoch that fenced it.
    await elector.startElection();
    expect(elector.currentEpoch()).toBeGreaterThan(7);
  });

  it("ignores a refusal that only concerns an earlier leadership of its own", async () => {
    let next = 5;
    const elector = new BullyElector({
      id: "solo",
      peers: [{ id: "solo", url: "mem://solo" }],
      transport: { election: async () => false, coordinator: async () => {} },
      claimEpoch: async () => next,
      log: () => {},
    });
    await elector.startElection();
    expect(elector.currentEpoch()).toBe(5);
    // A request admitted back when it led with epoch 3 was refused by a node at epoch 4.
    elector.stepDown(4);
    expect(elector.isLeader()).toBe(true);
    expect(elector.currentEpoch()).toBe(5);
    elector.stepDown(6);
    expect(elector.isLeader()).toBe(false);
    next = 7;
  });

  it("answers OK only to lower-priority coordinators", () => {
    const c = cluster(["c1", "c2", "c3"]);
    expect(c.get("c2").handleElection("c1")).toBe(true);
    expect(c.get("c2").handleElection("c3")).toBe(false);
  });
});
