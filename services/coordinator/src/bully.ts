import express from "express";

// Leader election among the coordinators with the Bully algorithm (Garcia-Molina, 1982).
//
// Every coordinator has a fixed priority: its position in COORDINATOR_PEERS (later = higher).
// The highest-priority coordinator that is alive becomes the leader:
//
//   1. A coordinator that notices there is no leader (at start, or when the leader's heartbeats
//      stop) sends ELECTION to every coordinator with a higher priority.
//   2. A higher coordinator that receives ELECTION answers OK ("I'm alive, I'll take over") and
//      starts its own election. The lower one then just waits for the result.
//   3. A coordinator that gets no OK from anyone higher has won. It claims a fencing epoch from the
//      storage nodes (fencing.ts) and announces COORDINATOR(id, epoch) to everyone.
//   4. The leader repeats COORDINATOR every heartbeat. A follower that hears nothing for
//      leaderTimeoutMs starts a new election. A coordinator that hears COORDINATOR from a LOWER
//      priority one "bullies" it: it starts an election, wins, and the lower one steps down.
//
// Bully alone is not safe when the network misbehaves (two coordinators can believe they lead for a
// moment). The fencing epoch is what makes that harmless: the storage nodes refuse the old leader.

export interface Peer {
  id: string;
  url: string;
}

export interface CoordinatorMessage {
  leader: string;
  epoch: number;
}

// How messages reach the other coordinators. HTTP in production, direct calls in tests.
export interface BullyTransport {
  // Resolves to true when the peer answered OK.
  election(peer: Peer, from: string): Promise<boolean>;
  coordinator(peer: Peer, message: CoordinatorMessage): Promise<void>;
}

export interface BullyOptions {
  id: string;
  // All coordinators including this one, lowest priority first.
  peers: Peer[];
  transport: BullyTransport;
  // Claims a fencing epoch of at least the given number; null when storage could not be reached.
  claimEpoch: (atLeast: number) => Promise<number | null>;
  // How often the leader announces itself (and everyone checks on the leader).
  heartbeatMs?: number;
  // A follower that has not heard from the leader for this long starts an election.
  leaderTimeoutMs?: number;
  // After an OK from a higher coordinator, how long to wait for its COORDINATOR message.
  victoryWaitMs?: number;
  now?: () => number;
  onChange?: (leader: boolean) => void;
  // What is electing, for log messages: "coordinator" (default) or "storage node".
  role?: string;
  log?: (message: string) => void;
}

export interface ElectionStatus {
  id: string;
  leader: string | null;
  isLeader: boolean;
  epoch: number;
  peers: string[];
}

export class BullyElector {
  private leader = false;
  private leaderId: string | null = null;
  private epoch = 0; // ours while leader, otherwise the highest announced
  private lastHeard = 0;
  private announcementsHeard = 0; // COORDINATOR messages accepted from higher coordinators
  private waitUntil = 0;
  private electing: Promise<void> | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private readonly now: () => number;
  private readonly heartbeatMs: number;
  private readonly leaderTimeoutMs: number;
  private readonly victoryWaitMs: number;
  private readonly log: (message: string) => void;
  private readonly role: string;

  constructor(private readonly options: BullyOptions) {
    if (!options.peers.some((p) => p.id === options.id)) {
      throw new Error(`${options.role ?? "coordinator"} ${options.id} is not in the peer list`);
    }
    this.now = options.now ?? Date.now;
    this.heartbeatMs = options.heartbeatMs ?? 1000;
    this.leaderTimeoutMs = options.leaderTimeoutMs ?? 3500;
    this.victoryWaitMs = options.victoryWaitMs ?? 4000;
    this.log = options.log ?? ((m) => console.log(m));
    this.role = options.role ?? "coordinator";
  }

  private priorityOf(id: string): number {
    return this.options.peers.findIndex((p) => p.id === id);
  }

  private get myPriority(): number {
    return this.priorityOf(this.options.id);
  }

  private others(): Peer[] {
    return this.options.peers.filter((p) => p.id !== this.options.id);
  }

  isLeader(): boolean {
    return this.leader;
  }

  // The fencing epoch to send to storage nodes; undefined while not the leader.
  currentEpoch(): number | undefined {
    return this.leader ? this.epoch : undefined;
  }

  status(): ElectionStatus {
    return {
      id: this.options.id,
      leader: this.leaderId,
      isLeader: this.leader,
      epoch: this.epoch,
      peers: this.options.peers.map((p) => p.id),
    };
  }

  private setLeader(value: boolean) {
    if (this.leader === value) return;
    this.leader = value;
    this.log(`${this.role} ${this.options.id} is ${value ? `now the leader (epoch ${this.epoch})` : "no longer the leader"}`);
    this.options.onChange?.(value);
  }

  // Starts an election, or joins the one already running.
  startElection(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.electing ??= this.runElection().finally(() => {
      this.electing = null;
    });
    return this.electing;
  }

  private async runElection(): Promise<void> {
    const { id, transport } = this.options;
    const higher = this.others().filter((p) => this.priorityOf(p.id) > this.myPriority);
    this.log(`${this.role} ${id} starts an election (asking ${higher.map((p) => p.id).join(", ") || "nobody"})`);
    const answers = await Promise.all(higher.map((p) => transport.election(p, id).catch(() => false)));
    if (answers.some(Boolean)) {
      // Someone stronger is alive and will win. Wait for its announcement; tick() retries if it never comes.
      this.waitUntil = this.now() + this.victoryWaitMs;
      return;
    }

    // Nobody higher answered: this coordinator wins, once it owns a fencing epoch.
    const heardBefore = this.announcementsHeard;
    const epoch = await this.options.claimEpoch(this.epoch + 1);
    if (epoch === null) {
      this.log(`${this.role} ${id} won the election but could not claim an epoch from the storage nodes; retrying`);
      return;
    }
    // A higher coordinator may have come up and announced itself while we were claiming. (A leader
    // remembered from before the election does not count: nobody higher answered just now.)
    if (this.stopped || this.announcementsHeard !== heardBefore) return;
    this.epoch = epoch;
    this.leaderId = id;
    this.waitUntil = 0;
    this.setLeader(true);
    this.announce();
  }

  private announce() {
    const message = { leader: this.options.id, epoch: this.epoch };
    for (const peer of this.others()) void this.options.transport.coordinator(peer, message).catch(() => {});
  }

  // ELECTION from another coordinator. Returns true for OK.
  handleElection(from: string): boolean {
    if (this.priorityOf(from) >= this.myPriority) return false;
    // A lower coordinator is looking for a leader: we are stronger, so we take over (or, if we
    // already lead, simply tell it so).
    if (this.leader) {
      const peer = this.options.peers.find((p) => p.id === from);
      if (peer) void this.options.transport.coordinator(peer, { leader: this.options.id, epoch: this.epoch }).catch(() => {});
    } else {
      void this.startElection();
    }
    return true;
  }

  // COORDINATOR from another coordinator.
  handleCoordinator({ leader, epoch }: CoordinatorMessage): void {
    if (leader === this.options.id || this.priorityOf(leader) < 0) return;
    if (this.priorityOf(leader) < this.myPriority) {
      // A weaker coordinator claims to lead while we are alive: bully it.
      if (!this.leader) void this.startElection();
      return;
    }
    this.epoch = Math.max(this.epoch, epoch);
    this.leaderId = leader;
    this.lastHeard = this.now();
    this.announcementsHeard++;
    this.waitUntil = 0;
    this.setLeader(false);
  }

  // A storage node refused us because it has seen a newer epoch: another coordinator has been
  // elected since. Stop acting as leader at once; the next tick finds out who leads now.
  stepDown(newerEpoch: number): void {
    // A request admitted under an earlier leadership of ours can be refused after we were
    // re-elected; that says nothing about the current epoch, which is newer.
    if (!this.leader || newerEpoch <= this.epoch) {
      this.epoch = Math.max(this.epoch, newerEpoch);
      return;
    }
    this.epoch = newerEpoch;
    this.log(`${this.role} ${this.options.id} was fenced off by epoch ${newerEpoch}, stepping down`);
    this.leaderId = null;
    this.lastHeard = 0;
    this.setLeader(false);
  }

  tick(): void {
    if (this.stopped) return;
    if (this.leader) {
      this.announce();
      return;
    }
    const t = this.now();
    if (t < this.waitUntil) return;
    if (this.leaderId === null || t - this.lastHeard > this.leaderTimeoutMs) {
      if (this.leaderId !== null) this.log(`${this.role} ${this.options.id} lost contact with leader ${this.leaderId}`);
      this.leaderId = null;
      void this.startElection();
    }
  }

  start(): void {
    this.stopped = false;
    void this.startElection();
    this.timer = setInterval(() => this.tick(), this.heartbeatMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.setLeader(false);
  }
}

// ---- HTTP ----

const TIMEOUT_MS = 800;

export const httpTransport: BullyTransport = {
  async election(peer, from) {
    const res = await fetch(`${peer.url}/cluster/election`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return false;
    return ((await res.json()) as { ok?: boolean }).ok === true;
  },
  async coordinator(peer, message) {
    await fetch(`${peer.url}/cluster/coordinator`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  },
};

// The coordinator-to-coordinator endpoints. Mounted at /cluster.
export function electionRouter(elector: BullyElector): express.Router {
  const router = express.Router();
  router.post("/election", (req, res) => {
    const from = req.body?.from;
    if (typeof from !== "string") {
      res.status(400).json({ error: "from is required" });
      return;
    }
    res.json({ ok: elector.handleElection(from) });
  });
  router.post("/coordinator", (req, res) => {
    const { leader, epoch } = req.body ?? {};
    if (typeof leader !== "string" || !Number.isInteger(epoch)) {
      res.status(400).json({ error: "leader and epoch are required" });
      return;
    }
    elector.handleCoordinator({ leader, epoch });
    res.json({ ok: true });
  });
  router.get("/status", (_req, res) => {
    res.json(elector.status());
  });
  return router;
}
