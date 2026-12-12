import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { REQUEST_STATUSES, RESOURCE_TYPES, SEVERITIES, listFeed } from "../api";
import { Layout } from "../components/Layout";
import { EmptyRow, Pager, SavedNote, Status, usePages } from "../components/common";
import { signedInUser } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/feed")({
  beforeLoad: async () => ({ user: await signedInUser() }),
  component: Feed,
});

function Feed() {
  const { user } = Route.useRouteContext();
  const pages = usePages();
  const [filter, setFilter] = useState({ type: "", severity: "", status: "" });
  const feed = useSaved(user.id, ["feed", filter.type, filter.severity, filter.status, pages.cursor ?? null], () =>
    listFeed({ data: { ...filter, cursor: pages.cursor } }),
  );
  const items = feed.data?.items ?? [];

  const choose = (name: keyof typeof filter, label: string, options: readonly string[], all: string) => (
    <label>
      {label}
      <select
        value={filter[name]}
        onChange={(e) => {
          setFilter((f) => ({ ...f, [name]: e.target.value }));
          pages.reset();
        }}
      >
        <option value="">{all}</option>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <Layout user={user}>
      <section>
        <h2>Public emergency feed{feed.data ? ` (${feed.data.total})` : ""}</h2>
        <div className="filters">
          {choose("type", "Type", RESOURCE_TYPES, "All types")}
          {choose("severity", "Severity", SEVERITIES, "All severities")}
          {choose("status", "Status", REQUEST_STATUSES, "All open")}
        </div>
        <SavedNote at={feed.savedAt} />
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Severity</th>
              <th>Area</th>
              <th>Status</th>
              <th>Reported</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && <EmptyRow columns={5} loading={feed.isPending} error={feed.error} text="Nothing to show." />}
            {items.map((r) => (
              <tr key={r.ref}>
                <td>{r.type}</td>
                <td>{r.severity}</td>
                <td>{r.area}</td>
                <td>
                  <Status value={r.status} />
                </td>
                <td>{new Date(r.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <Pager pages={pages} data={feed.data} />
      </section>
    </Layout>
  );
}
