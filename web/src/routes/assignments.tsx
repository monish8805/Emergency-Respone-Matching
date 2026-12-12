import { createFileRoute } from "@tanstack/react-router";
import { listAssignments } from "../api";
import { Layout } from "../components/Layout";
import { Amount, EmptyRow, Messages, SavedNote, Status, Contact, shortId, useAction } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/assignments")({
  beforeLoad: async () => ({ user: await userWithRole("RESOURCE_PROVIDER") }),
  component: Assignments,
});

function Assignments() {
  const { user } = Route.useRouteContext();
  const action = useAction(user.id);
  const assignments = useSaved(user.id, ["assignments"], () => listAssignments());
  const work = assignments.data?.items ?? [];

  return (
    <Layout user={user}>
      <Messages error={action.error} notice={action.notice} />
      <section>
        <h2>My assignments{assignments.data ? ` (${work.length})` : ""}</h2>
        <SavedNote at={assignments.savedAt} />
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Severity</th>
              <th>Location</th>
              <th>Details</th>
              <th>Status</th>
              <th>Requester</th>
              <th>My resource</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {work.length === 0 && (
              <EmptyRow columns={8} loading={assignments.isPending} error={assignments.error} text="Nothing is assigned to you." />
            )}
            {work.map((r) => (
              <tr key={r.id}>
                <td>
                  <Amount of={r} />
                </td>
                <td>{r.severity ?? "MEDIUM"}</td>
                <td>
                  {r.location}
                  {r.distanceKm != null && <small className="muted"> · {r.distanceKm} km</small>}
                </td>
                <td>{r.details || "—"}</td>
                <td>
                  <Status value={r.status} />
                </td>
                <td>
                  <Contact of={r.contact} />
                </td>
                <td className="mono">{r.resourceId ? shortId(r.resourceId) : "—"}</td>
                <td className="buttons">
                  {r.status === "ASSIGNED" && r.resourceId && (
                    <>
                      <button
                        onClick={() =>
                          void action.run({ kind: "answer", requestId: r.id, resourceId: r.resourceId!, answer: "accept" }, "Assignment accepted")
                        }
                      >
                        Accept
                      </button>
                      <button
                        className="secondary"
                        onClick={() =>
                          void action.run({ kind: "answer", requestId: r.id, resourceId: r.resourceId!, answer: "reject" }, "Assignment declined")
                        }
                      >
                        Decline
                      </button>
                    </>
                  )}
                  {r.status === "IN_PROGRESS" && (
                    <button onClick={() => void action.run({ kind: "requestStatus", id: r.id, status: "COMPLETED" }, "Marked as completed")}>
                      Mark completed
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </Layout>
  );
}
