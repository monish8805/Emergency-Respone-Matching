import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { REQUEST_STATUSES, SEVERITIES, listFeed, listResourceFeed } from "../api";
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

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase().replace("_", " ");

function FeedBody({ userId }: { userId: string }) {
  const pages = usePages();
  const [filter, setFilter] = useState({ type: "", severity: "", status: "" });
  // Who the feed shows: requests (made by requesters), free resources (offered by providers) or both.
  const [show, setShow] = useState<"all" | "requests" | "resources">("all");
  const feed = useSaved(userId, ["feed", filter.type, filter.severity, filter.status, pages.cursor ?? null], () =>
    listFeed({ data: { ...filter, cursor: pages.cursor } }),
  );
  const items = feed.data?.items ?? [];
  // Only the approximate area is public, so that is all the map can show (zone names have no position).
  const freeResources = useSaved(userId, ["feed-resources"], () => listResourceFeed());
  const { label } = useCategories();
  const resourceItems = (freeResources.data?.items ?? []).filter((r) => !filter.type || r.type === filter.type);
  const markers: Marker[] = [
    // Requests are red, free resources green.
    ...(show === "resources" ? [] : items).flatMap((r) => {
      const p = areaPoint(r.area);
      return p
        ? [{ ...p, colour: "#b71c1c", coarse: !r.areaName, lines: [`Request: ${label(r.type)}`, `Severity: ${cap(r.severity)}`, `Status: ${cap(r.status)}`, `Asked: ${new Date(r.createdAt).toLocaleString()}`, r.areaName ? `Area: ${r.areaName}` : `Approximate position: ${r.area}`] }]
        : [];
    }),
    ...(show === "requests" ? [] : resourceItems).flatMap((r) => {
      const p = areaPoint(r.area);
      return p ? [{ ...p, colour: "#2e7d32", coarse: !r.areaName, lines: [`Free resource: ${label(r.type)}`, "Status: Available", ...(r.areaName ? [`Area: ${r.areaName}`] : [`Approximate position: ${r.area}`])] }] : [];
    }),
  ];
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
        <h2>
          {show === "resources" ? `Free resources (${resourceItems.length})` : `${filter.status === "" ? "Waiting for a resource" : "Emergency requests"}${feed.data ? ` (${feed.data.total})` : ""}`}
        </h2>
        <p className="muted">
          Where help is needed (requests from requesters) and where it is on offer (free resources from providers). It shows only the type, severity,
          status, a general area and the time: no names, details or contact information. By default the requests listed are the ones that have no
          resource yet; choose All statuses to see every request.
        </p>
        <div className="filters">
          <label>
            Show
            <select value={show} onChange={(e) => setShow(e.target.value as typeof show)}>
              <option value="all">Requests and resources</option>
              <option value="requests">Requests (requesters)</option>
              <option value="resources">Free resources (providers)</option>
            </select>
          </label>
          {choose("type", "Type", typeOptions, "All types")}
          {show !== "resources" && choose("severity", "Severity", SEVERITIES, "All severities")}
          {show !== "resources" && choose("status", "Status", [{ value: "ALL", label: "All statuses" }, ...REQUEST_STATUSES], "Waiting (pending)")}
        </div>
        <SavedNote at={feed.savedAt} />
        {markers.length > 0 && (
          <>
            <p className="map-legend">
              <span><i style={{ background: "#b71c1c" }} />Request</span>
              <span><i style={{ background: "#2e7d32" }} />Free resource</span>
            </p>
            <OverviewMap markers={markers} />
            <p className="muted">Click a dot for details. Each dot is an approximate area (about 10 km), never an exact address.</p>
          </>
        )}
        {show !== "resources" && (
          <>
            {show === "all" && <h3>Requests ({feed.data?.total ?? 0})</h3>}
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
                <td>{r.areaName ?? r.area}</td>
                <td>
                  <Status value={r.status} />
                </td>
                <td>{new Date(r.createdAt).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
            <Pager pages={pages} data={feed.data} />
          </>
        )}
        {show !== "requests" && (
          <>
            {show === "all" && <h3>Free resources ({resourceItems.length})</h3>}
          <table>
            <thead>
              <tr>
                <th>Type</th>
                <th>Area</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {resourceItems.length === 0 && <EmptyRow columns={3} loading={freeResources.isPending} error={freeResources.error} text="No free resources." />}
              {resourceItems.map((r) => (
                <tr key={r.ref}>
                  <td>
                    <TypeName of={r.type} />
                  </td>
                  <td>{r.areaName ?? r.area}</td>
                  <td>
                    <Status value="AVAILABLE" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </>
        )}
      </section>
    </>
  );
}
