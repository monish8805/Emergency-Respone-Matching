import type { Stats } from "../api";
import { useCategories } from "./categories";

const readableStatus = (name: string) => name.charAt(0).toUpperCase() + name.slice(1).toLowerCase().replace("_", " ");

interface TileSpec {
  label: string;
  value: number;
  of?: number;
  // Drawn in red when it is above zero: something to act on.
  alert?: boolean;
}

function Board({ tiles, charts }: { tiles: TileSpec[]; charts: Array<{ title: string; counts: Record<string, number>; byType?: boolean }> }) {
  return (
    <section>
      <h2>Statistics</h2>
      <div className="tiles">
        {tiles.map((t) => (
          <Tile key={t.label} {...t} />
        ))}
      </div>
      <div className="charts">
        {charts.map((c) => (
          <BarChart key={c.title} {...c} />
        ))}
      </div>
    </section>
  );
}

// The administrator: the whole system.
export function Statistics({ stats: { requests, resources } }: { stats: Stats }) {
  return (
    <Board
      tiles={[
        { label: "Total requests", value: requests.total },
        { label: "Waiting for help", value: requests.byStatus.PENDING ?? 0, alert: true },
        { label: "Being helped", value: (requests.byStatus.ASSIGNED ?? 0) + (requests.byStatus.IN_PROGRESS ?? 0) },
        { label: "Resources free to use", value: resources.byStatus.AVAILABLE ?? 0, of: resources.total },
      ]}
      charts={[
        { title: "Requests by status", counts: requests.byStatus },
        { title: "Requests by type", counts: requests.byType, byType: true },
        { title: "Resources by status", counts: resources.byStatus },
      ]}
    />
  );
}

// A requester: their own requests.
export function RequesterStatistics({ stats: { requests } }: { stats: Stats }) {
  return (
    <Board
      tiles={[
        { label: "My requests", value: requests.total },
        { label: "Waiting for help", value: requests.byStatus.PENDING ?? 0, alert: true },
        { label: "Being helped", value: (requests.byStatus.ASSIGNED ?? 0) + (requests.byStatus.IN_PROGRESS ?? 0) },
        { label: "Completed", value: requests.byStatus.COMPLETED ?? 0 },
      ]}
      charts={[
        { title: "My requests by status", counts: requests.byStatus },
        { title: "My requests by type", counts: requests.byType, byType: true },
      ]}
    />
  );
}

// A provider: their resources, and the requests given to them.
export function ProviderStatistics({ stats: { requests, resources } }: { stats: Stats }) {
  const { PENDING: _none, ...jobs } = requests.byStatus;
  return (
    <Board
      tiles={[
        { label: "Waiting for my answer", value: requests.byStatus.ASSIGNED ?? 0, alert: true },
        { label: "In progress", value: requests.byStatus.IN_PROGRESS ?? 0 },
        { label: "Jobs completed", value: requests.byStatus.COMPLETED ?? 0 },
        { label: "Units free", value: resources.units.free, of: resources.units.total },
      ]}
      charts={[
        { title: "My jobs by status", counts: jobs },
        { title: "My resources by type", counts: resources.byType, byType: true },
        { title: "My resources by status", counts: resources.byStatus },
      ]}
    />
  );
}

const Tile = ({ label, value, of, alert = false }: { label: string; value: number; of?: number; alert?: boolean }) => (
  <div className={alert && value > 0 ? "tile alert" : "tile"}>
    <span>{label}</span>
    <strong>
      {value}
      {of !== undefined && <small> of {of}</small>}
    </strong>
  </div>
);

// One measure per chart, so one colour: the label beside each bar says which is which.
function BarChart({ title, counts, byType = false }: { title: string; counts: Record<string, number>; byType?: boolean }) {
  const { label, all } = useCategories();
  const readable = byType ? label : readableStatus;
  const isRemoved = (slug: string) => all.find((c) => c.slug === slug)?.active === false;
  // A removed category with nothing recorded is not worth a row; one with history keeps its bar.
  const rows = Object.entries(counts).filter(([name, n]) => n > 0 || !byType || !isRemoved(name));
  const largest = Math.max(1, ...rows.map(([, n]) => n));
  const total = rows.reduce((sum, [, n]) => sum + n, 0);
  return (
    <figure className="chart">
      <figcaption>{title}</figcaption>
      <ul>
        {rows.map(([name, n]) => (
          <li key={name} title={`${readable(name)}: ${n} of ${total} (${total ? Math.round((n / total) * 100) : 0}%)`}>
            <span>{readable(name)}</span>
            <span className="track">{n > 0 && <span className="bar" style={{ width: `${(n / largest) * 100}%` }} />}</span>
            <b>{n}</b>
          </li>
        ))}
      </ul>
    </figure>
  );
}
