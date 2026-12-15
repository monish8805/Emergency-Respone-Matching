import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { listUsers, setUserStatus } from "../api";
import { ROLE_LABEL } from "../auth";
import { Layout } from "../components/Layout";
import { EmptyRow, Messages, SavedNote, Status } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/users")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: Users,
});

function Users() {
  const { user } = Route.useRouteContext();
  const queryClient = useQueryClient();
  const users = useSaved(user.id, ["users"], () => listUsers());
  const account = useMutation({ mutationFn: setUserStatus, onSuccess: () => queryClient.invalidateQueries() });
  const accounts = users.data?.items ?? [];

  return (
    <Layout user={user}>
      <Messages error={account.error} />
      <section>
        <h2>Users{users.data ? ` (${users.data.total})` : ""}</h2>
        <SavedNote at={users.savedAt} />
        {users.data && (
          <p className="muted">
            {(["ADMIN", "REQUESTER", "RESOURCE_PROVIDER"] as const)
              .map((role) => `${accounts.filter((a) => a.role === role).length} ${ROLE_LABEL[role].toLowerCase()}s`)
              .join(" · ")}
            {" — "}
            {accounts.filter((a) => a.status === "ACTIVE").length} active, {accounts.filter((a) => a.status === "SUSPENDED").length} suspended,{" "}
            {accounts.filter((a) => a.status === "UNVERIFIED").length} unverified
          </p>
        )}
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Phone</th>
              <th>Role</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {accounts.length === 0 && <EmptyRow columns={6} loading={users.isPending} error={users.error} text="No users." />}
            {accounts.map((a) => (
              <tr key={a.id}>
                <td>{a.name}</td>
                <td>{a.email}</td>
                <td>{a.phone ?? "—"}</td>
                <td>{ROLE_LABEL[a.role]}</td>
                <td>
                  <Status value={a.status} />
                </td>
                <td>
                  {a.id !== user.id && a.status !== "UNVERIFIED" && (
                    <button
                      className="secondary"
                      disabled={account.isPending}
                      onClick={() => account.mutate({ data: { id: a.id, status: a.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE" } })}
                    >
                      {a.status === "ACTIVE" ? "Suspend" : "Reactivate"}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {users.data?.nextCursor && <p className="muted">Only the first {accounts.length} users are shown.</p>}
      </section>
    </Layout>
  );
}
