import { createFileRoute } from "@tanstack/react-router";
import { listResources } from "../api";
import { Layout } from "../components/Layout";
import { EmptyRow, Messages, Pager, ResourceActions, SavedNote, Status, freeOf, shortId, useAction, usePages } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/all-resources")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: AllResources,
});

function AllResources() {
  const { user } = Route.useRouteContext();
  const action = useAction(user.id);
  const resourcePages = usePages();
  const resources = useSaved(user.id, ["resources", resourcePages.cursor ?? null], () =>
    listResources({ data: { cursor: resourcePages.cursor } }),
  );
  const resourceItems = resources.data?.items ?? [];

  return (
    <Layout user={user}>
      <Messages error={action.error} notice={action.notice} />
      <section>
        <h2>Resources{resources.data ? ` (${resources.data.total})` : ""}</h2>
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
            {resourceItems.length === 0 && (
              <EmptyRow columns={6} loading={resources.isPending} error={resources.error} text="No resources registered." />
            )}
            {resourceItems.map((r) => (
              <tr key={r.id}>
                <td>{r.type}</td>
                <td>
                  {freeOf(r)} / {r.capacity ?? 1}
                </td>
                <td>{r.location}</td>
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
        <Pager pages={resourcePages} data={resources.data} />
      </section>
    </Layout>
  );
}
