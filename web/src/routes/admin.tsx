import { createFileRoute } from "@tanstack/react-router";
import { getStats, getSystem, listRequests, listResources, type EmergencyRequest as Request, type Resource, type SystemStatus } from "../api";
import { Statistics } from "../components/Charts";
import { Layout } from "../components/Layout";
import { useCategories } from "../components/categories";
import { OverviewMap, parsePoint, type Marker } from "../components/Map";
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
  const requests = useSaved(user.id, ["requests", null], () => listRequests({ data: {} }));
  const resources = useSaved(user.id, ["resources", null], () => listResources({ data: {} }));

  return (
    <Layout user={user}>
      <HealthPanel status={system.savedAt ? undefined : system.data} error={system.error?.message} loading={system.isPending} />
      {stats.data && <Statistics stats={stats.data} />}
      <LiveMap requests={requests.data?.items ?? []} resources={resources.data?.items ?? []} />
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

const RED = "#b71c1c"; // requests
const GREEN = "#2e7d32"; // free resources
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase().replace("_", " ");

// Open requests (red) and free resources (green) on a map; click a dot for the details. Anything whose
// location is a zone name rather than coordinates cannot be placed, so it is counted but not drawn.
function LiveMap({ requests, resources }: { requests: Request[]; resources: Resource[] }) {
  const { label } = useCategories();
  const where = (r: { location: string; place?: string }) => (r.place ? r.place.split(",").slice(0, 3).join(",") : r.location);
  const items: { at: string; marker: Omit<Marker, "lat" | "lng"> }[] = [
    ...requests
      .filter((r) => r.status === "PENDING" || r.status === "ASSIGNED" || r.status === "IN_PROGRESS")
      .map((r) => ({
        at: r.location,
        marker: {
          colour: RED,
          lines: [`Request: ${label(r.type)} x ${r.quantity}`, `Severity: ${cap(r.severity ?? "MEDIUM")}`, `Status: ${cap(r.status)}`, `Location: ${where(r)}`, ...(r.details ? [`Details: ${r.details}`] : [])],
        },
      })),
    ...resources
      .filter((r) => r.status === "AVAILABLE")
      .map((r) => ({
        at: r.location,
        marker: { colour: GREEN, lines: [`Free resource: ${label(r.type)}`, `Capacity: ${r.capacity}`, `Location: ${where(r)}`] },
      })),
  ];
  const markers: Marker[] = items.flatMap((i) => {
    const p = parsePoint(i.at);
    return p ? [{ ...p, ...i.marker }] : [];
  });
  return (
    <section>
      <h2>Live map</h2>
      <p className="map-legend">
        <span><i style={{ background: RED }} />Request (waiting, assigned or in progress)</span>
        <span><i style={{ background: GREEN }} />Free resource</span>
      </p>
      <OverviewMap markers={markers} />
      <p className="muted">Click a dot for its category, status and location.</p>
      {items.length > markers.length && (
        <p className="muted">{items.length - markers.length} more use a zone name instead of coordinates, so they are not on the map.</p>
      )}
    </section>
  );
}
