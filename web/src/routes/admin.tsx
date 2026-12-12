import { createFileRoute } from "@tanstack/react-router";
import { getStats, getSystem, type SystemStatus } from "../api";
import { Statistics } from "../components/Charts";
import { Layout } from "../components/Layout";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/admin")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: AdminDashboard,
});

function AdminDashboard() {
  const { user } = Route.useRouteContext();
  const system = useSaved(user.id, ["system"], () => getSystem());
  const stats = useSaved(user.id, ["stats"], () => getStats());

  return (
    <Layout user={user}>
      <HealthPanel status={system.savedAt ? undefined : system.data} error={system.error?.message} loading={system.isPending} />
      {stats.data && <Statistics stats={stats.data} />}
    </Layout>
  );
}

function HealthPanel({ status, error, loading }: { status?: SystemStatus; error?: string; loading: boolean }) {
  if (loading) return <div className="health muted">Checking services…</div>;
  if (error || !status) {
    return (
      <div className="health">
        <Chip label="Request service" state="down" detail={error ?? "unreachable"} />
      </div>
    );
  }
  const nodes = status.coordinator.nodes ?? [];
  return (
    <div className="health">
      <Chip label="Request service" state={status.requestService === "up" ? "up" : "down"} />
      <Chip label="RabbitMQ" state={status.rabbitmq} />
      <Chip
        label="Coordinator"
        state={status.coordinator.reachable ? "up" : "down"}
        detail={status.coordinator.reachable ? undefined : status.coordinator.error}
      />
      {(status.coordinator.shards ?? []).map((sh) => (
        <Chip
          key={sh.shard}
          label={`Shard ${sh.shard}`}
          // Below a majority the shard refuses reads and writes, so that counts as down.
          state={sh.live === sh.total ? "up" : sh.live >= (sh.quorum ?? 1) ? "degraded" : "down"}
          detail={`${sh.live}/${sh.total} nodes${nodes
            .filter((n) => n.shard === sh.shard && n.status !== "up")
            .map((n) => ` · ${n.id} ${n.status}`)
            .join("")}`}
        />
      ))}
    </div>
  );
}

function Chip({ label, state, detail }: { label: string; state: "up" | "down" | "degraded" | "unknown"; detail?: string }) {
  return (
    <span className={`chip ${state}`} title={detail}>
      <span className="dot" />
      {label}
      {detail && <small>{detail}</small>}
    </span>
  );
}
