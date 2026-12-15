import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PAGE_SIZE, type Resource, type ResourceType } from "../api";
import { useCategories } from "./categories";
import { perform, type Performed } from "../offline/client";
import type { Action } from "../offline/sync";

// Runs a change (saved on the device first) and reports how it went.
export function useAction(userId: string) {
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const mutation = useMutation({
    mutationFn: ({ action }: { action: Action; done?: string }) => perform(userId, action),
    onMutate: () => setNotice(null),
    onSuccess: (result: Performed, { done }) => {
      if (result.state === "queued") return setNotice("Saved on this device. It will be sent automatically.");
      const released = (result.body as { releasedRequestId?: string } | null)?.releasedRequestId;
      setNotice(released ? "That resource was serving a request, which is waiting to be matched again." : (done ?? null));
      return queryClient.invalidateQueries();
    },
  });
  // Resolves to false when the server refused, so that a form keeps what was typed.
  const run = (action: Action, done?: string) => mutation.mutateAsync({ action, done }).then(() => true, () => false);
  return { run, busy: mutation.isPending, error: mutation.error, notice };
}

export function Messages({ error, notice }: { error?: Error | null; notice?: string | null }) {
  if (error) return <div className="banner error">{error.message}</div>;
  return notice ? <div className="banner ok">{notice}</div> : null;
}

export const SavedNote = ({ at }: { at: number | null }) =>
  at ? <p className="muted">Offline copy from {new Date(at).toLocaleString()}.</p> : null;

// A location for people to read: the place name when there is one (hover for the full address), otherwise
// the stored text. The coordinates behind it are only used by the backend to measure distance.
export function PlaceLabel({ location, place }: { location: string; place?: string }) {
  if (!place) return <>{location}</>;
  const short = place.split(",").slice(0, 2).join(",").trim();
  return (
    <span title={place} style={{ cursor: "help", textDecoration: "underline dotted" }}>
      {short}
    </span>
  );
}

export const Status = ({ value }: { value: string }) => <span className={`badge ${value}`}>{value.replace("_", " ")}</span>;

export function EmptyRow({ columns, loading, error, text }: { columns: number; loading: boolean; error: Error | null; text: string }) {
  return (
    <tr>
      <td colSpan={columns} className="empty">
        {error ? `Could not load: ${error.message}` : loading ? "Loading…" : text}
      </td>
    </tr>
  );
}

// The category to use now: the one picked if it is still offered, otherwise the first offered one.
// "" while the list is loading or when the administrator has no category left.
export function useChosenType(picked: ResourceType): ResourceType {
  const { active } = useCategories();
  return active.some((c) => c.slug === picked) ? picked : (active[0]?.slug ?? "");
}

// Offers only the categories that are active: a removed one cannot be chosen for anything new.
export function TypeSelect({ value, onChange }: { value: ResourceType; onChange: (v: ResourceType) => void }) {
  const { active, loaded } = useCategories();
  if (active.length === 0) {
    return (
      <select disabled>
        <option>{loaded ? "No category is available" : "Loading…"}</option>
      </select>
    );
  }
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)}>
      {active.map((c) => (
        <option key={c.slug} value={c.slug}>
          {c.label}
        </option>
      ))}
    </select>
  );
}

// The name of a category for display, including removed ones (falls back to the stored value).
export function TypeName({ of }: { of: string }) {
  return <>{useCategories().label(of)}</>;
}

// Cursors of the pages already passed; the list on screen starts after the last one.
export function usePages() {
  const [trail, setTrail] = useState<string[]>([]);
  return {
    cursor: trail[trail.length - 1],
    page: trail.length + 1,
    previous: () => setTrail((t) => t.slice(0, -1)),
    next: (cursor: string) => setTrail((t) => [...t, cursor]),
    reset: () => setTrail([]),
  };
}

export function Pager({ pages, data }: { pages: ReturnType<typeof usePages>; data?: { nextCursor: string | null; total: number } }) {
  if (pages.page === 1 && !data?.nextCursor) return null;
  return (
    <div className="pager">
      <button type="button" onClick={pages.previous} disabled={pages.page === 1}>
        Previous
      </button>
      <span className="muted">
        Page {pages.page} of {Math.max(1, Math.ceil((data?.total ?? 0) / PAGE_SIZE))}
      </span>
      <button type="button" onClick={() => data?.nextCursor && pages.next(data.nextCursor)} disabled={!data?.nextCursor}>
        Next
      </button>
    </div>
  );
}

// The part of a resource id worth showing ("water-9f3a…" has its type in front).
export const shortId = (id: string) => id.slice(id.indexOf("-") + 1, id.indexOf("-") + 9);

export function Contact({ of }: { of?: { name: string; phone: string | null; email: string } | null }) {
  if (!of) return <>—</>;
  return (
    <>
      <strong>{of.name}</strong>
      {of.phone && (
        <small className="hint">
          <a href={`tel:${of.phone}`}>{of.phone}</a>
        </small>
      )}
      <small className="hint">
        <a href={`mailto:${of.email}`}>{of.email}</a>
      </small>
    </>
  );
}

// Where a matched request is in its delivery, in words: the provider answers first, then the administrator runs it.
export function Stage({ of }: { of: { status: string; acceptedAt?: string } }) {
  if (of.status === "ASSIGNED") {
    return <small className="hint">{of.acceptedAt ? "Accepted by the provider. Waiting for the admin to start" : "Waiting for the provider to accept"}</small>;
  }
  return of.status === "IN_PROGRESS" ? <small className="hint">Delivery under way</small> : null;
}

// Withdraw or offer a resource. Its ASSIGNED state follows from the units in use and is not chosen.
export function ResourceActions({ resource, onSet }: { resource: Resource; onSet: (status: "AVAILABLE" | "UNAVAILABLE") => void }) {
  if (resource.status === "UNAVAILABLE") return <button onClick={() => onSet("AVAILABLE")}>Make available</button>;
  const inUse = (resource.capacity ?? 1) - freeOf(resource);
  return (
    <button
      className="secondary"
      onClick={() =>
        (inUse === 0 || confirm("Requests are using this resource. Withdraw it and send them back to waiting?")) && onSet("UNAVAILABLE")
      }
    >
      Withdraw
    </button>
  );
}

export const freeOf = (r: Resource) => r.available ?? (r.status === "ASSIGNED" ? 0 : (r.capacity ?? 1));

// "water × 50", with a note when the request was split because no resource had enough.
export function Amount({ of }: { of: { type: string; quantity?: number; requestedQuantity?: number; splitFrom?: string } }) {
  const quantity = of.quantity ?? 1;
  return (
    <>
      <TypeName of={of.type} /> × {quantity}
      {(of.requestedQuantity ?? quantity) > quantity && <small className="hint">part of {of.requestedQuantity} asked for</small>}
      {of.splitFrom && <small className="hint">remaining part</small>}
    </>
  );
}
