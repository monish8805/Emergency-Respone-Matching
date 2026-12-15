import { useState, type FormEvent } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Layout } from "../components/Layout";
import { LocationPicker } from "../components/Map";
import { Messages, TypeSelect, useAction, useChosenType } from "../components/common";
import { userWithRole } from "../guard";

export const Route = createFileRoute("/new-resource")({
  beforeLoad: async () => ({ user: await userWithRole("RESOURCE_PROVIDER") }),
  component: NewResource,
});

function NewResource() {
  const { user } = Route.useRouteContext();
  const navigate = useNavigate();
  const action = useAction(user.id);
  const submit = async (body: Record<string, unknown>) => {
    const ok = await action.run({ kind: "registerResource", body });
    // Back to the dashboard, which lists the new resource (or that it is waiting to be sent).
    if (ok) await navigate({ to: "/provider" });
    return ok;
  };

  return (
    <Layout user={user}>
      <Messages error={action.error} />
      <div className="stack">
        <ResourceForm busy={action.busy} onSubmit={submit} />
      </div>
    </Layout>
  );
}

function ResourceForm({ busy, onSubmit }: { busy: boolean; onSubmit: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [picked, setType] = useState("");
  const type = useChosenType(picked);
  const [capacity, setCapacity] = useState("1");
  const [location, setLocation] = useState("");
  const [place, setPlace] = useState("");
  const [availability, setAvailability] = useState(true);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    await onSubmit({ type, capacity: Number(capacity), location, ...(place ? { place } : {}), availability });
  };

  return (
    <form onSubmit={submit}>
      <h2>Register resource / volunteer</h2>
      <label>
        Type
        <TypeSelect value={type} onChange={setType} />
      </label>
      <label>
        Capacity
        <input type="number" min={1} max={100000} value={capacity} onChange={(e) => setCapacity(e.target.value)} required />
      </label>
      <LocationPicker value={location} place={place} onChange={(where, name) => (setLocation(where), setPlace(name ?? ""))} />
      <label className="check">
        <input type="checkbox" checked={availability} onChange={(e) => setAvailability(e.target.checked)} />
        Available now
      </label>
      <button type="submit" disabled={busy || !type}>
        {busy ? "Registering…" : "Register resource"}
      </button>
    </form>
  );
}
