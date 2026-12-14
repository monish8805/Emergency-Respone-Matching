import { useEffect, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { getCluster, type Cluster } from "../api";
import { Layout } from "../components/Layout";
import { userWithRole } from "../guard";

export const Route = createFileRoute("/system")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: LiveSystem,
});

// What changed between two snapshots, in words.
function changes(before: Cluster, after: Cluster): string[] {
  const out: string[] = [];
  const leader = (c: Cluster) => c.coordinators.find((x) => x.leader);
  const now = leader(after);
  if (leader(before)?.name !== now?.name) out.push(now ? `${now.name} is now the leader (epoch ${now.epoch})` : "There is no leader");
  for (const c of after.coordinators) {
    const was = before.coordinators.find((x) => x.name === c.name);
    if (was && was.reachable !== c.reachable) out.push(`${c.name} ${c.reachable ? "is back" : "stopped answering"}`);
  }
  const status = new Map(before.shards.flatMap((s) => s.nodes).map((n) => [n.id, n.status]));
  for (const n of after.shards.flatMap((s) => s.nodes)) {
    if (status.has(n.id) && status.get(n.id) !== n.status) out.push(`Storage node ${n.id} is ${n.status}`);
  }
  for (const s of after.shards) {
    const was = before.shards.find((x) => x.shard === s.shard)?.primary;
    if (s.primary !== undefined && was !== undefined && s.primary !== was) {
      out.push(s.primary ? `${s.primary} is now the primary of shard ${s.shard}` : `Shard ${s.shard} has no primary`);
    }
  }
  return out;
}

function LiveSystem() {
  const { user } = Route.useRouteContext();
  const cluster = useQuery({ queryKey: ["cluster"], queryFn: () => getCluster(), refetchInterval: 1500, retry: false });
  const previous = useRef<Cluster | null>(null);
  const [events, setEvents] = useState<string[]>([]);
  const data = cluster.data;

  useEffect(() => {
    if (!data) return;
    // Between leaders the storage view is empty: compare with the last full one.
    if (previous.current) {
      const time = new Date().toLocaleTimeString();
      const found = changes(previous.current, data).map((text) => `${time}  ${text}`);
      if (found.length) setEvents((all) => [...found.reverse(), ...all].slice(0, 12));
    }
    previous.current = data.shards.length ? data : { ...data, shards: previous.current?.shards ?? [] };
  }, [data]);

  return (
    <Layout user={user}>
      {cluster.error && <div className="banner warn">No answer just now ({cluster.error.message}). Showing the last picture.</div>}
      {!data && <p className="muted">Reading the system…</p>}
      {data && (
        <>
          <section>
            <h2>Coordinators</h2>
            <div className="cards">
              {data.coordinators.map((c) => (
                <div key={c.name} className={`node ${!c.reachable ? "down" : c.leader ? "leader" : "up"}`}>
                  <strong>{c.name}</strong>
                  <span>{!c.reachable ? "DOWN" : c.leader ? `LEADER · epoch ${c.epoch}` : "standby"}</span>
                </div>
              ))}
            </div>
          </section>

          <section>
            <h2>Storage shards</h2>
            {data.shards.length === 0 && <p className="muted">Waiting for a leader to report the storage nodes…</p>}
            <div className="cards wide">
              {data.shards.map((s) => (
                <div key={s.shard} className="shard">
                  <strong>Shard {s.shard}</strong>
                  <span className={s.live < s.quorum ? "bad" : "muted"}>
                    {s.live} of {s.total} nodes up{s.live < s.quorum ? " · below majority, not serving" : ""}
                  </span>
                  <div className="cards">
                    {s.nodes.map((n) => (
                      <div key={n.id} className={`node ${n.status}${s.primary === n.id ? " primary" : ""}`}>
                        <strong>{n.id}</strong>
                        <span>{s.primary === n.id ? "PRIMARY" : n.status.toUpperCase()}</span>
                      </div>
                    ))}
                  </div>
                  <small>
                    {s.stored
                      ? `${s.stored.requests} requests · ${s.stored.resources} resources · ${s.stored.users} users`
                      : "counting…"}
                  </small>
                </div>
              ))}
            </div>
          </section>

          <section>
            <h2>Match queue (RabbitMQ)</h2>
            {data.queues ? (
              <div className="tiles">
                {(
                  [
                    ["Waiting to be matched", data.queues.waiting],
                    ["Retrying", data.queues.retry],
                    ["Failed (dead letter)", data.queues.dead],
                    ["Matching workers", data.queues.consumers],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label} className="tile">
                    <span>{label}</span>
                    <strong>{value}</strong>
                  </div>
                ))}
              </div>
            ) : (
              <div className="banner error">RabbitMQ is not answering.</div>
            )}
          </section>

          <section>
            <h2>What just happened</h2>
            {events.length === 0 ? (
              <p className="muted">
                Nothing yet. Keep this page open and run <code>docker compose stop storage-s0-a</code> or{" "}
                <code>docker compose stop coordinator-3</code>, then <code>start</code> it again.
              </p>
            ) : (
              <ul className="events">
                {events.map((e, i) => (
                  <li key={`${e}-${i}`}>{e}</li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </Layout>
  );
}
