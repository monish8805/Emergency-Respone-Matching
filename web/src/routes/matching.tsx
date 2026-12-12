import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { listMatching, type Candidate, type EmergencyRequest } from "../api";
import { Layout } from "../components/Layout";
import { Amount, EmptyRow, Messages, SavedNote, shortId, useAction } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/matching")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: Matching,
});

function Matching() {
  const { user } = Route.useRouteContext();
  const action = useAction(user.id);
  const matching = useSaved(user.id, ["matching"], () => listMatching());
  const items = matching.data?.items ?? [];

  return (
    <Layout user={user}>
      <Messages error={action.error} notice={action.notice} />
      <section>
        <h2>Manual matching{matching.data ? ` (${items.length} waiting)` : ""}</h2>
        <p className="muted">
          Requests the system could not match by itself. You may choose a resource from another area; its provider still has to accept.
        </p>
        <SavedNote at={matching.savedAt} />
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Severity</th>
              <th>Location</th>
              <th>Details</th>
              <th>Waiting since</th>
              <th>Resource</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && <EmptyRow columns={7} loading={matching.isPending} error={matching.error} text="Nothing is waiting." />}
            {items.map(({ request, candidates }) => (
              <Row
                key={request.id}
                request={request}
                candidates={candidates}
                busy={action.busy}
                onAssign={(resourceId) =>
                  void action.run({ kind: "assign", requestId: request.id, resourceId }, "Assigned. The provider has to accept it.")
                }
              />
            ))}
          </tbody>
        </table>
      </section>
    </Layout>
  );
}

function Row({
  request,
  candidates,
  busy,
  onAssign,
}: {
  request: EmergencyRequest;
  candidates: Candidate[];
  busy: boolean;
  onAssign: (resourceId: string) => void;
}) {
  const [chosen, setChosen] = useState("");
  // The list refreshes by itself, so the chosen resource may have been taken meanwhile.
  const value = candidates.some((c) => c.id === chosen) ? chosen : "";
  return (
    <tr>
      <td>
        <Amount of={request} />
      </td>
      <td>{request.severity ?? "MEDIUM"}</td>
      <td>{request.location}</td>
      <td>{request.details || "—"}</td>
      <td>{new Date(request.createdAt).toLocaleString()}</td>
      <td>
        {candidates.length === 0 ? (
          <span className="muted">No free {request.type} resource</span>
        ) : (
          <select value={value} onChange={(e) => setChosen(e.target.value)}>
            <option value="">Choose…</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.location}
                {c.distanceKm != null ? ` (${c.distanceKm} km)` : ""}, {c.free} of {c.capacity} free, {shortId(c.id)}
              </option>
            ))}
          </select>
        )}
      </td>
      <td>
        <button disabled={!value || busy} onClick={() => onAssign(value)}>
          Assign
        </button>
      </td>
    </tr>
  );
}
