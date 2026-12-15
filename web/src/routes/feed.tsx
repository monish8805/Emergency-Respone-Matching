import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { REQUEST_STATUSES, SEVERITIES, listFeed } from "../api";
import { useCategories } from "../components/categories";
import { Layout } from "../components/Layout";
import { OverviewMap, areaPoint, type Marker } from "../components/Map";
import { EmptyRow, Pager, SavedNote, Status, TypeName, usePages } from "../components/common";
import { signedInUser } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/feed")({
  beforeLoad: async () => ({ user: await signedInUser() }),
  component: Feed,
});

function Feed() {
  const { user } = Route.useRouteContext();
  // The body is a child of Layout: the categories are provided by Layout, so they can only be read below it.
  return (
    <Layout user={user}>
      <FeedBody userId={user.id} />
    </Layout>
  );
}

function FeedBody({ userId }: { userId: string }) {
  const pages = usePages();
  const [filter, setFilter] = useState({ type: "", severity: "", status: "" });
  const feed = useSaved(userId, ["feed", filter.type, filter.severity, filter.status, pages.cursor ?? null], () =>
    listFeed({ data: { ...filter, cursor: pages.cursor } }),
  );
  const items = feed.data?.items ?? [];
  // Only the approximate area is public, so that is all the map can show (zone names have no position).
  const markers: Marker[] = items.flatMap((r) => {
    const p = areaPoint(r.area);
    return p ? [{ ...p, colour: r.status === "PENDING" ? "#b71c1c" : "#ef6c00", title: `${r.type}, ${r.severity.toLowerCase()} (${r.status.toLowerCase().replace("_", " ")})` }] : [];
  });
  // Deleted categories stay in the filter: their requests are still part of the history.
  const typeOptions = useCategories().all.map((c) => ({ value: c.slug, label: c.active ? c.label : `${c.label} (deleted)` }));

  const choose = (name: keyof typeof filter, label: string, options: ReadonlyArray<string | { value: string; label: string }>, all: string) => (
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
        {options.map((o) => {
          const { value, label } = typeof o === "string" ? { value: o, label: o } : o;
          return (
            <option key={value} value={value}>
              {label}
            </option>
          );
        })}
      </select>
    </label>
  );

  return (
    <>
      <section>
        <h2>Waiting for a resource{feed.data ? ` (${feed.data.total})` : ""}</h2>
        <p className="muted">
          Emergency requests that have no resource yet, so everyone can see where help is still needed. It shows only the type, severity, status,
          a general area and the time: no names, details or contact information. Requests that are already matched are not listed here; pick
          another status in the filter to see them.
        </p>
        <div className="filters">
          {choose("type", "Type", typeOptions, "All types")}
          {choose("severity", "Severity", SEVERITIES, "All severities")}
          {choose("status", "Status", REQUEST_STATUSES, "Waiting (pending)")}
        </div>
        <SavedNote at={feed.savedAt} />
        {markers.length > 0 && (
          <>
            <OverviewMap markers={markers} />
            <p className="muted">Each dot is an approximate area (about 10 km), never an exact address.</p>
          </>
        )}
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
                <td>
                  <TypeName of={r.type} />
                </td>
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
    </>
  );
}
