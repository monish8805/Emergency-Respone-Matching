// Fills a running Compose stack with demo accounts, resources and requests in every state.
// Usage: node scripts/seed-demo.mjs      (safe to run again: nothing is created twice)
// For local demos only: the demo accounts have a published password.
import { readFileSync } from "node:fs";

const AUTH = process.env.AUTH_URL ?? "http://localhost:3008";
const API = process.env.API_URL ?? "http://localhost:3005";
const PASSWORD = "demo password 123";

const env = Object.fromEntries(
  readFileSync(new URL("../.env", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => /^[A-Z_]+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).replace(/^["']|["']$/g, "")]),
);

async function call(url, { method = "GET", body, token, key } = {}, allow = []) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok && !allow.includes(res.status)) throw new Error(`${method} ${url} -> ${res.status} ${data.error ?? ""}`);
  return data;
}

const login = async (email, password) => (await call(`${AUTH}/auth/login`, { method: "POST", body: { email, password } })).accessToken;
const admin = await login(env.ADMIN_EMAIL, env.ADMIN_PASSWORD);

const people = {
  asha: ["REQUESTER", "Asha (requester)"],
  ravi: ["REQUESTER", "Ravi (requester)"],
  meera: ["RESOURCE_PROVIDER", "Meera (provider)"],
  kiran: ["RESOURCE_PROVIDER", "Kiran (provider)"],
};
const token = { admin }; // the administrator runs the delivery after a provider accepts
for (const [who, [role, name]] of Object.entries(people)) {
  const email = `${who}@demo.example`;
  // 409 means the account is already there.
  await call(`${AUTH}/admin/users`, { method: "POST", token: admin, body: { email, role, name, password: PASSWORD, phone: "+919876543210" } }, [409]);
  token[who] = await login(email, PASSWORD);
}

const resources = [
  ["meera", "water", "Zone A", 50],
  ["meera", "food", "Zone B", 100],
  ["meera", "medicine", "12.9716, 77.5946", 20],
  ["kiran", "shelter", "Zone C", 30],
  ["kiran", "transportation", "Zone D", 4],
];
for (const [i, [who, type, location, capacity]] of resources.entries()) {
  await call(`${API}/resources`, { method: "POST", token: token[who], key: `demo-resource-${i}`, body: { type, location, capacity } });
}

// Each step is something a person does on a dashboard.
const requests = [
  { by: "asha", type: "water", location: "Zone A", severity: "CRITICAL", quantity: 40, peopleAffected: 120, details: "Flooded street, no drinking water", then: "assigned" },
  { by: "asha", type: "food", location: "Zone B", severity: "HIGH", quantity: 60, peopleAffected: 60, details: "Meals for a relief camp", then: "accept", provider: "meera" },
  { by: "ravi", type: "medicine", location: "12.9750, 77.5990", severity: "HIGH", quantity: 5, peopleAffected: 8, details: "Insulin and first-aid kits", then: "complete", provider: "meera" },
  { by: "ravi", type: "shelter", location: "Zone C", severity: "MEDIUM", quantity: 12, peopleAffected: 12, details: "Three families need a place tonight", then: "decline", provider: "kiran" },
  { by: "asha", type: "transportation", location: "Zone D", severity: "LOW", quantity: 1, peopleAffected: 4, details: "Lift to the hospital, no longer urgent", then: "cancel" },
  { by: "ravi", type: "water", location: "Zone E", severity: "MEDIUM", quantity: 10, peopleAffected: 25, details: "Nobody has registered water here yet", then: "wait" },
];

for (const [i, { by, then, provider, ...body }] of requests.entries()) {
  const created = await call(`${API}/requests`, { method: "POST", token: token[by], key: `demo-request-${i}`, body });
  const read = () => call(`${API}/requests/${created.id}`, { token: token[by] });
  let now = await read();
  // Matching happens in the background.
  for (let tries = 0; then !== "wait" && now.status === "PENDING" && !now.declinedResourceIds?.length && tries < 60; tries++) {
    await new Promise((r) => setTimeout(r, 500));
    now = await read();
  }
  const answer = (what) =>
    call(`${API}/assignments/${created.id}/${what}`, { method: "POST", token: token[provider], body: { resourceId: now.resourceId } });
  const setStatus = (status, who) => call(`${API}/requests/${created.id}/status`, { method: "PUT", token: token[who], body: { status } });
  if (then === "accept" && now.status === "ASSIGNED") await answer("accept");
  if (then === "complete" && now.status === "ASSIGNED") {
    await answer("accept");
    await setStatus("COMPLETED", "admin");
  }
  if (then === "decline" && now.status === "ASSIGNED") await answer("reject");
  if (then === "cancel" && now.status !== "CANCELLED") await setStatus("CANCELLED", by);
  now = await read();
  console.log(`${by.padEnd(5)} ${body.type.padEnd(15)} ${body.severity.padEnd(9)} ${now.status}`);
}
console.log(`\nDemo accounts: ${Object.keys(people).map((w) => `${w}@demo.example`).join(", ")}  (password: ${PASSWORD})`);
