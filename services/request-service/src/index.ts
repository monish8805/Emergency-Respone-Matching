import {
  CoordinatorStore,
  DEFAULT_TOKEN_SETTINGS,
  MatchPublisher,
  createSessionCheck,
  createVerifier,
  loadPublicKey,
} from "@emergency/shared";
import { createRequestApp } from "./app";
import { clusterSnapshot } from "./cluster";

const port = Number(process.env.PORT ?? 3005);
const coordinatorUrl = process.env.COORDINATOR_URL ?? "http://localhost:3006";
const rabbitUrl = process.env.RABBITMQ_URL ?? "amqp://localhost:5672";

// The publisher connects lazily and reconnects on its own, so this service starts
// (and keeps serving reads) even while RabbitMQ is down.
const store = new CoordinatorStore(coordinatorUrl);
const publisher = new MatchPublisher(rabbitUrl);

// Tokens are verified with the auth service's PUBLIC key only: this service cannot issue any.
// There is no default: without the key it refuses to start rather than run open.
const publicKeyEnv = process.env.JWT_PUBLIC_KEY;
if (!publicKeyEnv) {
  console.error("JWT_PUBLIC_KEY is required (generate keys with: node scripts/gen-auth-secrets.mjs)");
  process.exit(1);
}
const verify = createVerifier({
  publicKey: await loadPublicKey(publicKeyEnv),
  settings: {
    issuer: process.env.JWT_ISSUER ?? DEFAULT_TOKEN_SETTINGS.issuer,
    audience: process.env.JWT_AUDIENCE ?? DEFAULT_TOKEN_SETTINGS.audience,
  },
  // A logged-out or suspended user's token stops working within 5 seconds (not only when it expires).
  isActive: createSessionCheck(store, 5000),
});

const app = createRequestApp({
  store,
  verify,
  publishMatch: (requestId) => publisher.publish({ requestId }),
  checkRabbit: () => publisher.check(),
  coordinatorHealth: () => store.health(),
  cluster: () => clusterSnapshot(coordinatorUrl.split(",").map((u) => u.trim()).filter(Boolean), store, () => publisher.depths()),
  // Optional: ZONES="Zone A,Zone B" refuses any other zone name (coordinates are always accepted).
  zones: (process.env.ZONES ?? "").split(",").map((z) => z.trim()).filter(Boolean),
});

const server = app.listen(port, () => console.log(`request service on :${port}`));

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close();
    void publisher.close().finally(() => process.exit(0));
  });
}
