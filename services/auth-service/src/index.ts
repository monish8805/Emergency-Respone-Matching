import { CoordinatorStore, DEFAULT_TOKEN_SETTINGS, createSessionCheck, createVerifier, loadPrivateKey, loadPublicKey, signAccessToken } from "@emergency/shared";
import { createAuthApp, ensureAdmin } from "./app";
import { BrevoMailer, ConsoleMailer, type Mailer, type NoticeMailer } from "./mailer";
import { sendNotices } from "./notices";

const port = Number(process.env.PORT ?? 3008);
const coordinatorUrl = process.env.COORDINATOR_URL ?? "http://localhost:3006";

// No defaults for secrets: without keys the service refuses to start instead of running insecurely.
const privateEnv = process.env.JWT_PRIVATE_KEY;
const publicEnv = process.env.JWT_PUBLIC_KEY;
if (!privateEnv || !publicEnv) {
  console.error("JWT_PRIVATE_KEY and JWT_PUBLIC_KEY are required (generate them with: node scripts/gen-auth-secrets.mjs)");
  process.exit(1);
}
const settings = {
  issuer: process.env.JWT_ISSUER ?? DEFAULT_TOKEN_SETTINGS.issuer,
  audience: process.env.JWT_AUDIENCE ?? DEFAULT_TOKEN_SETTINGS.audience,
};
// One-time codes are stored as keyed hashes; the key must be set (no default).
const otpSecret = process.env.OTP_SECRET;
if (!otpSecret || otpSecret.length < 32) {
  console.error("OTP_SECRET (at least 32 characters) is required (generate it with: node scripts/gen-auth-secrets.mjs)");
  process.exit(1);
}

// How the code is delivered. "brevo" is the real thing and the default; "console" only prints the code
// to this service's log, for development, and has to be asked for by name.
const provider = process.env.EMAIL_PROVIDER ?? "brevo";
let mailer: Mailer & NoticeMailer;
if (provider === "console") {
  console.warn("EMAIL_PROVIDER=console: verification codes are written to this log and NOT emailed. Do not use this in production.");
  mailer = new ConsoleMailer();
} else if (provider === "brevo") {
  const apiKey = process.env.BREVO_API_KEY;
  const senderEmail = process.env.BREVO_SENDER_EMAIL;
  if (!apiKey || !senderEmail) {
    console.error("EMAIL_PROVIDER=brevo needs BREVO_API_KEY and BREVO_SENDER_EMAIL (a sender verified in your Brevo account). For development set EMAIL_PROVIDER=console.");
    process.exit(1);
  }
  mailer = new BrevoMailer({ apiKey, sender: { email: senderEmail, name: process.env.BREVO_SENDER_NAME ?? "Emergency Response" } });
} else {
  console.error(`unknown EMAIL_PROVIDER "${provider}" (use "brevo" or "console")`);
  process.exit(1);
}

const [privateKey, publicKey] = await Promise.all([loadPrivateKey(privateEnv), loadPublicKey(publicEnv)]);
const store = new CoordinatorStore(coordinatorUrl);

// Access tokens are also refused once their session was revoked (logout, suspension).
const verify = createVerifier({ publicKey, settings, isActive: createSessionCheck(store) });

const app = createAuthApp({
  store,
  verify,
  mailer,
  otpSecret,
  issueAccessToken: (principal, ttl) => signAccessToken(privateKey, principal, settings, ttl),
});

// The first administrator comes from the environment (a Secret in Kubernetes), never from the code.
// Retried until storage is reachable; an existing account is never touched.
const adminEmail = process.env.ADMIN_EMAIL;
const adminPassword = process.env.ADMIN_PASSWORD;
if (adminEmail && adminPassword) {
  void (async () => {
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        console.log(`admin account ${await ensureAdmin(store, adminEmail, adminPassword, Date.now, process.env.ADMIN_PHONE)}`);
        return;
      } catch (err) {
        if (err instanceof Error && err.name === "ZodError") {
          console.error(`ADMIN_EMAIL / ADMIN_PASSWORD are not valid (password needs 6+ characters): ${err.message}`);
          return;
        }
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    console.error("could not create the admin account: storage never became reachable");
  })();
}

// Assignment emails (see notices.ts).
const appUrl = process.env.APP_URL ?? "http://localhost:3000";
let notifying = false;
setInterval(async () => {
  if (notifying) return;
  notifying = true;
  try {
    await sendNotices(store, mailer, appUrl);
  } catch (err) {
    console.error(`could not check for assignment emails: ${String(err)}`);
  } finally {
    notifying = false;
  }
}, 5000).unref();

const server = app.listen(port, () => console.log(`auth service on :${port}`));
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    server.close();
    process.exit(0);
  });
}
