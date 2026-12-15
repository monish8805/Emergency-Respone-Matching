import { createFileRoute } from "@tanstack/react-router";
import { getStats, listResources } from "../api";
import { ProviderStatistics } from "../components/Charts";
import { Layout } from "../components/Layout";
import { EmptyRow, Messages, Pager, SavedNote, Status, ResourceActions, TypeName, freeOf, shortId, useAction, usePages, PlaceLabel } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/provider")({
  beforeLoad: async () => ({ user: await userWithRole("RESOURCE_PROVIDER") }),
  component: ProviderDashboard,
});

function ProviderDashboard() {
  const { user } = Route.useRouteContext();
  const action = useAction(user.id);
  const stats = useSaved(user.id, ["stats"], () => getStats());
  const pages = usePages();
  const resources = useSaved(user.id, ["resources", pages.cursor ?? null], () => listResources({ data: { cursor: pages.cursor } }));
  const mine = resources.data?.items ?? [];

  return (
    <Layout user={user}>
      <Messages error={action.error} notice={action.notice} />
      {stats.data && <ProviderStatistics stats={stats.data} />}
      <section>
        <h2>My resources{resources.data ? ` (${resources.data.total})` : ""}</h2>
        <SavedNote at={resources.savedAt} />
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Free / capacity</th>
              <th>Location</th>
              <th>Status</th>
              <th></th>
              <th>ID</th>
            </tr>
          </thead>
          <tbody>
            {mine.length === 0 && <EmptyRow columns={6} loading={resources.isPending} error={resources.error} text="No resources registered." />}
            {mine.map((r) => (
              <tr key={r.id}>
                <td>
                  <TypeName of={r.type} />
                </td>
                <td>
                  {freeOf(r)} / {r.capacity ?? 1}
                </td>
                <td>
                  <PlaceLabel location={r.location} place={r.place} />
                </td>
                <td>
                  <Status value={r.status} />
                </td>
                <td className="buttons">
                  <ResourceActions resource={r} onSet={(status) => void action.run({ kind: "resourceStatus", id: r.id, status })} />
                </td>
                <td className="mono">{shortId(r.id)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager pages={pages} data={resources.data} />
      </section>
    </Layout>
  );
}
