import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { addCategory, getStats, removeCategory, type Category } from "../api";
import { Layout } from "../components/Layout";
import { useCategories } from "../components/categories";
import { EmptyRow, Messages, SavedNote } from "../components/common";
import { userWithRole } from "../guard";
import { useSaved } from "../offline/client";

export const Route = createFileRoute("/categories")({
  beforeLoad: async () => ({ user: await userWithRole("ADMIN") }),
  component: Categories,
});

function Categories() {
  const { user } = Route.useRouteContext();
  // The body is a child of Layout: the categories are provided by Layout, so they can only be read below it.
  return (
    <Layout user={user}>
      <CategoriesBody userId={user.id} />
    </Layout>
  );
}

function CategoriesBody({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  const { all, loaded } = useCategories();
  const stats = useSaved(userId, ["stats"], () => getStats());
  const [open, setOpen] = useState(false);

  const refresh = () => queryClient.invalidateQueries();
  const remove = useMutation({ mutationFn: removeCategory, onSuccess: refresh });
  const restore = useMutation({
    mutationFn: (c: Category) => addCategory({ data: { label: c.label, description: c.description } }),
    onSuccess: refresh,
  });

  const active = all.filter((c) => c.active);
  const removed = all.filter((c) => !c.active);
  const used = (c: Category) => ({
    requests: stats.data?.requests.byType[c.slug] ?? 0,
    resources: stats.data?.resources.byType[c.slug] ?? 0,
  });

  const row = (c: Category, action: "remove" | "restore") => (
    <tr key={c.slug}>
      <td>
        <strong>{c.label}</strong>
        {c.description && <small className="hint">{c.description}</small>}
      </td>
      <td className="mono">{c.slug}</td>
      <td>{used(c).requests}</td>
      <td>{used(c).resources}</td>
      <td className="buttons">
        {action === "remove" ? (
          <button
            type="button"
            className="secondary"
            disabled={remove.isPending}
            onClick={() =>
              confirm(
                `Delete "${c.label}"?\n\nRequesters and providers will no longer be able to choose it. Existing requests and resources keep it in their history, and you can restore it later.`,
              ) && remove.mutate({ data: { slug: c.slug } })
            }
          >
            Delete
          </button>
        ) : (
          <>
            <button type="button" className="secondary" disabled={restore.isPending} onClick={() => restore.mutate(c)}>
              Restore
            </button>
            {used(c).requests + used(c).resources === 0 && (
              <button
                type="button"
                className="secondary"
                disabled={remove.isPending}
                onClick={() =>
                  confirm(`Delete "${c.label}" permanently?\n\nNothing ever used it, so it is erased completely. This cannot be undone.`) &&
                  remove.mutate({ data: { slug: c.slug, permanent: true } })
                }
              >
                Delete permanently
              </button>
            )}
          </>
        )}
      </td>
    </tr>
  );

  const head = (
    <thead>
      <tr>
        <th>Category</th>
        <th>Stored as</th>
        <th>Requests</th>
        <th>Resources</th>
        <th></th>
      </tr>
    </thead>
  );

  return (
    <>
      <Messages error={remove.error ?? restore.error} />
      <section>
        <div className="section-head">
          <div>
            <h2>Categories{loaded ? ` (${active.length})` : ""}</h2>
            <p className="muted">What requesters can ask for and providers can offer.</p>
          </div>
          <button type="button" onClick={() => setOpen(true)}>
            + Add category
          </button>
        </div>
        <SavedNote at={stats.savedAt} />
        <table>
          {head}
          <tbody>
            {active.length === 0 && <EmptyRow columns={5} loading={!loaded} error={null} text="No category is available. Add one." />}
            {active.map((c) => row(c, "remove"))}
          </tbody>
        </table>
      </section>

      {removed.length > 0 && (
        <section>
          <h2>Deleted ({removed.length})</h2>
          <p className="muted">Not offered for new requests or resources any more. Their history stays in every list and in the statistics. A deleted category that was never used can be erased for good.</p>
          <table>
            {head}
            <tbody>{removed.map((c) => row(c, "restore"))}</tbody>
          </table>
        </section>
      )}

      {open && <AddCategory onClose={() => setOpen(false)} onAdded={refresh} />}
    </>
  );
}

// The side panel for a new category: slides in from the right, closes with Cancel, the X, Esc or a click outside.
function AddCategory({ onClose, onAdded }: { onClose: () => void; onAdded: () => unknown }) {
  const [label, setLabel] = useState("");
  const [description, setDescription] = useState("");
  const create = useMutation({
    mutationFn: addCategory,
    onSuccess: async () => {
      await onAdded();
      onClose();
    },
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    create.mutate({ data: { label: label.trim(), description: description.trim() } });
  };

  return (
    <div className="drawer-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-labelledby="add-category-title">
        <header className="drawer-head">
          <div>
            <h2 id="add-category-title">Add category</h2>
            <p className="muted">Add a new thing people can request or offer.</p>
          </div>
          <button type="button" className="drawer-close" aria-label="Close" onClick={onClose}>
            ×
          </button>
        </header>
        <form onSubmit={submit}>
          <div className="drawer-body">
            {create.error && <div className="banner error">{create.error.message}</div>}
            <label>
              Name *
              <input
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Ambulance"
                minLength={2}
                maxLength={40}
                required
                autoFocus
              />
              <small className="hint">Shown to requesters and providers. It must be different from every other category.</small>
            </label>
            <label>
              Description
              <textarea
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="What this category covers…"
                maxLength={200}
                rows={4}
              />
              <small className="hint">Optional. Only administrators see it.</small>
            </label>
          </div>
          <footer className="drawer-foot">
            <button type="button" className="secondary" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" disabled={create.isPending || label.trim().length < 2}>
              {create.isPending ? "Creating…" : "Create category"}
            </button>
          </footer>
        </form>
      </aside>
    </div>
  );
}
