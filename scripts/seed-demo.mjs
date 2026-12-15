// Fills a running Compose stack with demo accounts, resources and requests in every state, all around
// Hyderabad and Sangareddy. Every location is a real place found on OpenStreetMap: its name is shown on
// the screens and its coordinates are what the matcher measures distance with.
// Usage: node scripts/seed-demo.mjs      (safe to run again: nothing is created twice)
// For local demos only: the demo accounts have a published password.
import { readFileSync } from "node:fs";

const AUTH = process.env.AUTH_URL ?? "http://localhost:3008";
const API = process.env.API_URL ?? "http://localhost:3005";
const PASSWORD = process.env.DEMO_PASSWORD ?? "demo password 123"; // DEMO_PASSWORD overrides it for accounts whose password was changed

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
  await call(`${AUTH}/admin/users`, { method: "POST", token: admin, body: { email, role, name, password: PASSWORD, phone: "+919876543210" } }, process.env.DEMO_PASSWORD ? [409, 400] : [409]);
  token[who] = await login(email, PASSWORD);
}

// The demo accounts own the data (the administrator runs deliveries, see below).
// Real places from OpenStreetMap: name for people, coordinates for distance.
const PLACES = {
  osmania: { at: "17.37295, 78.47427", place: "Osmania General Hospital, NH44;NH65;NH163, Feelkhana, Afzalgunj, Ward 50 Begum Bazar, Greater Hyderabad Municipal Corporation Central Zone, Hyderabad, Nampally mandal, Hyderabad, Telangana, 500012, India" },
  gandhi: { at: "17.42312, 78.50345", place: "Gandhi Hospital, Boyiguda Road, Musheerabad, Zamistanpur, Marredpally mandal, Greater Hyderabad Municipal Corporation North Zone, Hyderabad, Musheerabad mandal, Hyderabad, Telangana, 500003, India" },
  sangaHosp: { at: "17.62613, 78.08150", place: "DISTRICT HOSPITAL SANGAREDDY, Sangareddy mandal, Sangareddy, Telangana, 502001, India" },
  secbad: { at: "17.43386, 78.50205", place: "Secunderabad Junction, Regimental Bazar Main Road, Marredpally mandal, Secunderabad, Hyderabad, Telangana, 500003, India" },
  hitec: { at: "17.44901, 78.38314", place: "HITEC City, Cyber Towers - Madhapur Main Road, Vittal Rao Nagar, Madhapur, Ward 104 Kondapur, Greater Hyderabad Municipal Corporation West Zone, Hyderabad, Serilingampalle mandal, Ranga Reddy, Telangana, 500081, India" },
  charminar: { at: "17.36160, 78.47464", place: "Charminar, Charminar Circle, Laad Bazaar, Khilwat, Ward 49 Ghansi Bazar, Greater Hyderabad Municipal Corporation South Zone, Hyderabad, Bahadurpura mandal, Hyderabad, Telangana, 500002, India" },
  stadium: { at: "17.39957, 78.47300", place: "Lal Bahadur Shastri Stadium, Control Room Road, Fateh Maidan, Ward 78 Gunfoundry, Greater Hyderabad Municipal Corporation Central Zone, Hyderabad, Nampally mandal, Hyderabad, Telangana, 500001, India" },
  mgbs: { at: "17.37978, 78.48618", place: "Mahatma Gandhi Bus Station (Red Line), TGSRTC MGBS  Bus Station Inner Road, Imlibun, Koti, Ward 30 Dabeerpura, Greater Hyderabad Municipal Corporation South Zone, Hyderabad, Nampally mandal, Hyderabad, Telangana, 500002, India" },
  sangaBus: { at: "17.62690, 78.08607", place: "Sangareddy Old Bus Stand, Old National Highway 161, Tadlapalle, Sangareddy mandal, Sangareddy, Telangana, 502001, India" },
  gachibowli: { at: "17.44362, 78.35196", place: "Gachibowli, Ward 105 Gachibowli, Greater Hyderabad Municipal Corporation West Zone, Hyderabad, Serilingampalle mandal, Ranga Reddy, Telangana, 500032, India" },
  dsnr: { at: "17.36844, 78.52286", place: "Dilsukhnagar, Vijaywada Highway, Madhurapuri, Gaddiannaram, Ward 25 Moosarambagh, Greater Hyderabad Municipal Corporation South Zone, Hyderabad, Saroornagar mandal, Ranga Reddy, Telangana, 500035, India" },
  ameerpet: { at: "17.43750, 78.44825", place: "Ameerpet, Ward 98 Ameerpet, Greater Hyderabad Municipal Corporation Central Zone, Hyderabad, Ameerpet mandal, Hyderabad, Telangana, 500038, India" },
  indira: { at: "17.49284, 78.50754", place: "Indiranagar, Alwal, Ward 134 Alwal, Greater Hyderabad Municipal Corporation North Zone, Hyderabad, Alwal mandal, Medchal–Malkajgiri, Telangana, 500015, India" },
  uppal: { at: "17.40251, 78.56126", place: "Uppal, Ward 7 Chilka Nagar, Greater Hyderabad Municipal Corporation East Zone, Hyderabad, Uppal mandal, Medchal–Malkajgiri, Telangana, 500039, India" },
  banjara: { at: "17.41775, 78.43990", place: "Banjara Hills, Ward 92 Venkateshwara Colony, Greater Hyderabad Municipal Corporation Central Zone, Hyderabad, Shaikpet mandal, Hyderabad, Telangana, 500034, India" },
  kukat: { at: "17.49380, 78.40177", place: "KPHB Colony, Nizampet - JNTU Road Mumbai Highway, Satavahana Nagar, Ward 123 Hydernagar, Greater Hyderabad Municipal Corporation West Zone, Hyderabad, Kukatpally mandal, Medchal–Malkajgiri, Telangana, 500072, India" },
  patan: { at: "17.52861, 78.26743", place: "Patancheru, Ward 113 Patancheruvu, Greater Hyderabad Municipal Corporation West Zone, Hyderabad, Patancheruvu mandal, Sangareddy, Telangana, 502319, India" },
  medchal: { at: "17.63399, 78.48431", place: "Medchal, Medchal mandal, Medchal–Malkajgiri, Telangana, 501401, India" },
};
const at = (key) => ({ location: PLACES[key].at, place: PLACES[key].place });

// Healthcare categories (409 means they already exist).
for (const label of ["Ambulance", "Hospital"]) await call(`${API}/categories`, { method: "POST", token: admin, body: { label } }, [409]);

// [provider, category, place, capacity]
const resources = [
  ["meera", "hospital", "osmania", 60], // beds
  ["meera", "ambulance", "secbad", 2],
  ["meera", "water", "hitec", 500], // litres
  ["meera", "medicine", "banjara", 40], // kits
  ["meera", "shelter", "stadium", 150], // places
  ["kiran", "hospital", "gandhi", 40],
  ["kiran", "hospital", "sangaHosp", 25],
  ["kiran", "ambulance", "dsnr", 2],
  ["kiran", "ambulance", "sangaBus", 1],
  ["kiran", "food", "kukat", 300], // meals
  ["kiran", "transportation", "mgbs", 6], // vehicles
  ["kiran", "water", "patan", 400],
];
const ownerOf = {}; // resource id -> who registered it, so the right provider answers an assignment
for (const [i, [who, type, place, capacity]] of resources.entries()) {
  const r = await call(`${API}/resources`, { method: "POST", token: token[who], key: `real-resource-${i}`, body: { type, ...at(place), capacity } });
  ownerOf[r.id] = who;
}

// Each step is something a person does on a dashboard:
//   wait = left for the matcher, assigned = matched and not yet answered, accept = the provider accepted,
//   progress = accepted and the administrator started the delivery, complete = delivered,
//   decline = the provider said no, cancel = the requester cancelled.
const requests = [
  { by: "asha", type: "ambulance", place: "secbad", severity: "CRITICAL", quantity: 1, peopleAffected: 1, details: "Passenger collapsed on platform 3, chest pain", then: "complete" },
  { by: "ravi", type: "hospital", place: "uppal", severity: "HIGH", quantity: 4, peopleAffected: 4, details: "Four people injured in a bus collision on the ring road", then: "progress" },
  { by: "asha", type: "water", place: "gachibowli", severity: "MEDIUM", quantity: 150, peopleAffected: 300, details: "Pipeline burst, apartment blocks without drinking water", then: "progress" },
  { by: "ravi", type: "food", place: "dsnr", severity: "HIGH", quantity: 120, peopleAffected: 120, details: "Meals for families whose homes are flooded", then: "assigned" },
  { by: "asha", type: "shelter", place: "charminar", severity: "CRITICAL", quantity: 40, peopleAffected: 40, details: "Old buildings damaged by heavy rain, families need a place tonight", then: "complete" },
  { by: "ravi", type: "medicine", place: "ameerpet", severity: "MEDIUM", quantity: 10, peopleAffected: 10, details: "Insulin and blood-pressure tablets for elderly residents", then: "accept" },
  { by: "asha", type: "transportation", place: "sangaBus", severity: "MEDIUM", quantity: 2, peopleAffected: 80, details: "Buses needed to move villagers to a relief camp", then: "assigned" },
  { by: "ravi", type: "ambulance", place: "sangaHosp", severity: "HIGH", quantity: 1, peopleAffected: 2, details: "Road accident on the highway near Sangareddy", then: "assigned" },
  { by: "asha", type: "hospital", place: "patan", severity: "LOW", quantity: 2, peopleAffected: 2, details: "Two workers with minor injuries from a factory fire, no longer urgent", then: "cancel" },
  { by: "ravi", type: "shelter", place: "medchal", severity: "HIGH", quantity: 25, peopleAffected: 25, details: "Families displaced by a fire in Medchal", then: "decline" },
  { by: "asha", type: "food", place: "indira", severity: "LOW", quantity: 30, peopleAffected: 30, details: "Food packets for a community kitchen", then: "wait" },
];

for (const [i, { by, then, place, ...body }] of requests.entries()) {
  const created = await call(`${API}/requests`, { method: "POST", token: token[by], key: `real-request-${i}`, body: { ...body, ...at(place) } });
  const read = () => call(`${API}/requests/${created.id}`, { token: token[by] });
  let now = await read();
  // Matching happens in the background.
  for (let tries = 0; then !== "wait" && now.status === "PENDING" && !now.declinedResourceIds?.length && tries < 60; tries++) {
    await new Promise((r) => setTimeout(r, 500));
    now = await read();
  }
  const provider = ownerOf[now.resourceId];
  const answer = (what) =>
    call(`${API}/assignments/${created.id}/${what}`, { method: "POST", token: token[provider], body: { resourceId: now.resourceId } });
  const setStatus = (status, who) => call(`${API}/requests/${created.id}/status`, { method: "PUT", token: token[who], body: { status } });
  if (now.status === "ASSIGNED" && provider) {
    if (then === "accept") await answer("accept");
    if (then === "progress") (await answer("accept"), await setStatus("IN_PROGRESS", "admin"));
    if (then === "complete") (await answer("accept"), await setStatus("IN_PROGRESS", "admin"), await setStatus("COMPLETED", "admin"));
    if (then === "decline") await answer("reject");
  }
  if (then === "cancel" && now.status !== "CANCELLED") await setStatus("CANCELLED", by);
  now = await read();
  console.log(`${by.padEnd(5)} ${body.type.padEnd(15)} ${body.severity.padEnd(9)} ${now.status.padEnd(12)} ${PLACES[place].place.split(", ").slice(0, 2).join(", ")}`);
}
console.log(`\nDemo accounts: ${Object.keys(people).map((w) => `${w}@demo.example`).join(", ")}  (password: ${PASSWORD})`);
