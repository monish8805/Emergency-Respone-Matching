import { createFileRoute } from "@tanstack/react-router";
import { getStats, nextStatuses, listRequests } from "../api";
import { RequesterStatistics } from "../components/Charts";
import { Layout } from "../components/Layout";
import { Amount, EmptyRow, Messages, Pager, SavedNote, Stage, Status, Contact, useAction, usePages, PlaceLabel } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/requester")({
  beforeLoad: async () => ({ user: await userWithRole("REQUESTER") }),
  component: RequesterDashboard,
});

function RequesterDashboard() {
  const { user } = Route.useRouteContext();
  const action = useAction(user.id);
  const stats = useSaved(user.id, ["stats"], () => getStats());
  const pages = usePages();
  const requests = useSaved(user.id, ["requests", pages.cursor ?? null], () => listRequests({ data: { cursor: pages.cursor } }));
  const items = requests.data?.items ?? [];

  return (
    <Layout user={user}>
      <Messages error={action.error} notice={action.notice} />
      {stats.data && <RequesterStatistics stats={stats.data} />}
      <section>
        <h2>My requests{requests.data ? ` (${requests.data.total})` : ""}</h2>
        <SavedNote at={requests.savedAt} />
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Severity</th>
              <th>Location</th>
              <th>Details</th>
              <th>Status</th>
              <th>Helper</th>
              <th>Created</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && <EmptyRow columns={8} loading={requests.isPending} error={requests.error} text="No requests yet." />}
            {items.map((r) => (
              <tr key={r.id}>
                <td>
                  <Amount of={r} />
                </td>
                <td>{r.severity ?? "MEDIUM"}</td>
                <td>
                  <PlaceLabel location={r.location} place={r.place} />
                </td>
                <td>
                  {r.details || "—"}
                  {r.peopleAffected != null && <small className="hint">{r.peopleAffected} people affected</small>}
                </td>
                <td>
                  <Status value={r.status} />
                  <Stage of={r} />
                </td>
                <td>
                  <Contact of={r.contact} />
                  {r.contact && r.distanceKm != null && <small className="hint">{r.distanceKm} km away</small>}
                </td>
                <td>{new Date(r.createdAt).toLocaleString()}</td>
                <td className="buttons">
                  {nextStatuses(r).includes("CANCELLED") && (
                    <button
                      className="secondary"
                      onClick={() =>
                        confirm("Cancel this request?") &&
                        void action.run({ kind: "requestStatus", id: r.id, status: "CANCELLED" }, "Request cancelled")
                      }
                    >
                      Cancel
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager pages={pages} data={requests.data} />
      </section>
    </Layout>
  );
}
