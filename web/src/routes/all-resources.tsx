import { createFileRoute } from "@tanstack/react-router";
import { listResources } from "../api";
import { Layout } from "../components/Layout";
import { EmptyRow, Pager, SavedNote, Status, TypeName, freeOf, shortId, usePages, PlaceLabel } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/all-resources")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: AllResources,
});

function AllResources() {
  const { user } = Route.useRouteContext();
  const resourcePages = usePages();
  const resources = useSaved(user.id, ["resources", resourcePages.cursor ?? null], () =>
    listResources({ data: { cursor: resourcePages.cursor } }),
  );
  const resourceItems = resources.data?.items ?? [];

  return (
    <Layout user={user}>
      <section>
        <h2>Resources{resources.data ? ` (${resources.data.total})` : ""}</h2>
        <p className="muted">Registered by providers. Only the provider who owns a resource can withdraw or offer it.</p>
        <SavedNote at={resources.savedAt} />
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Free / capacity</th>
              <th>Location</th>
              <th>Status</th>
              <th>ID</th>
            </tr>
          </thead>
          <tbody>
            {resourceItems.length === 0 && (
              <EmptyRow columns={5} loading={resources.isPending} error={resources.error} text="No resources registered." />
            )}
            {resourceItems.map((r) => (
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
                <td className="mono">{shortId(r.id)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager pages={resourcePages} data={resources.data} />
      </section>
    </Layout>
  );
}
