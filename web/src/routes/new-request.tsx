import { useState, type FormEvent } from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { SEVERITIES, type Severity } from "../api";
import { Layout } from "../components/Layout";
import { LocationPicker } from "../components/Map";
import { Messages, TypeSelect, useAction, useChosenType } from "../components/common";
import { userWithRole } from "../guard";

export const Route = createFileRoute("/new-request")({
  beforeLoad: async () => ({ user: await userWithRole("REQUESTER") }),
  component: NewRequest,
});

function NewRequest() {
  const { user } = Route.useRouteContext();
  const navigate = useNavigate();
  const action = useAction(user.id);
  const submit = async (body: Record<string, unknown>) => {
    const ok = await action.run({ kind: "createRequest", body });
    // Back to the list, which shows the new request (or that it is waiting to be sent).
    if (ok) await navigate({ to: "/requester" });
    return ok;
  };

  return (
    <Layout user={user}>
      <Messages error={action.error} />
      <div className="stack">
        <RequestForm busy={action.busy} onSubmit={submit} />
      </div>
    </Layout>
  );
}

function RequestForm({ busy, onSubmit }: { busy: boolean; onSubmit: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [picked, setType] = useState("");
  const type = useChosenType(picked);
  const [severity, setSeverity] = useState<Severity>("MEDIUM");
  const [quantity, setQuantity] = useState("1");
  const [people, setPeople] = useState("");
  const [location, setLocation] = useState("");
  const [details, setDetails] = useState("");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = {
      type,
      severity,
      quantity: Number(quantity),
      ...(people === "" ? {} : { peopleAffected: Number(people) }),
      location,
      details,
    };
    await onSubmit(body);
  };

  return (
    <form onSubmit={submit}>
      <h2>Emergency request</h2>
      <label>
        Type
        <TypeSelect value={type} onChange={setType} />
      </label>
      <label>
        Severity
        <select value={severity} onChange={(e) => setSeverity(e.target.value as Severity)}>
          {SEVERITIES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>
      <label>
        Quantity needed
        <input type="number" min={1} max={100000} value={quantity} onChange={(e) => setQuantity(e.target.value)} required />
      </label>
      <label>
        People affected
        <input type="number" min={0} max={10000000} value={people} onChange={(e) => setPeople(e.target.value)} placeholder="optional" />
      </label>
      <label>
        Location
        <input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Zone A  or  12.97, 77.59" required />
        <small className="hint">A zone name, or latitude, longitude. It is shown (approximately) on the public feed. Or pick it on the map.</small>
      </label>
      <LocationPicker value={location} onPick={setLocation} />
      <label>
        Details
        <textarea value={details} onChange={(e) => setDetails(e.target.value)} placeholder="Need drinking water for 20 people" rows={3} />
      </label>
      <button type="submit" disabled={busy || !type}>
        {busy ? "Submitting…" : "Submit request"}
      </button>
    </form>
  );
}
