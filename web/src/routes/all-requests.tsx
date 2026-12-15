import { createFileRoute } from "@tanstack/react-router";
import { nextStatuses, listRequests } from "../api";
import { Layout } from "../components/Layout";
import { Amount, EmptyRow, Messages, Pager, SavedNote, Stage, shortId, useAction, usePages, PlaceLabel } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/all-requests")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: AllRequests,
});

function AllRequests() {
  const { user } = Route.useRouteContext();
  const action = useAction(user.id);
  const requestPages = usePages();
  const requests = useSaved(user.id, ["requests", requestPages.cursor ?? null], () => listRequests({ data: { cursor: requestPages.cursor } }));
  const requestItems = requests.data?.items ?? [];

  return (
    <Layout user={user}>
      <Messages error={action.error} notice={action.notice} />
      <section>
        <h2>Requests &amp; deliveries{requests.data ? ` (${requests.data.total})` : ""}</h2>
        <SavedNote at={requests.savedAt} />
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Severity</th>
              <th>Location</th>
              <th>Details</th>
              <th>Status</th>
              <th>Assigned resource</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {requestItems.length === 0 && <EmptyRow columns={7} loading={requests.isPending} error={requests.error} text="No requests yet." />}
            {requestItems.map((r) => (
              <tr key={r.id}>
                <td>
                  <Amount of={r} />
                </td>
                <td>{r.severity ?? "MEDIUM"}</td>
                <td>
                  <PlaceLabel location={r.location} place={r.place} />
                </td>
                <td>{r.details || "—"}</td>
                <td>
                  <select
                    className={`status ${r.status}`}
                    value={r.status}
                    disabled={nextStatuses(r).length === 0}
                    onChange={(e) => void action.run({ kind: "requestStatus", id: r.id, status: e.target.value })}
                  >
                    {[r.status, ...nextStatuses(r)].map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                  <Stage of={r} />
                </td>
                <td className="mono">{r.resourceId ? shortId(r.resourceId) : "—"}</td>
                <td>{new Date(r.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager pages={requestPages} data={requests.data} />
      </section>
    </Layout>
  );
}
