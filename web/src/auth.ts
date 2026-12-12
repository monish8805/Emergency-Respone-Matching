import { createServerFn } from "@tanstack/react-start";

// Server functions for signing in and out. They run on the web server: the browser sends the form,
// the server talks to the auth service and answers by setting HttpOnly cookies. No token is ever
// returned to the page (only who the user is).

export type Role = "ADMIN" | "REQUESTER" | "RESOURCE_PROVIDER";
export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: "ACTIVE" | "SUSPENDED";
}

export const ROLE_LABEL: Record<Role, string> = {
  ADMIN: "Administrator",
  REQUESTER: "Requester",
  RESOURCE_PROVIDER: "Resource provider",
};

// The signed-in user, or null. Used to guard pages.
export const getSession = createServerFn({ method: "GET" }).handler(async (): Promise<SessionUser | null> => {
  const { currentUser } = await import("./auth.server");
  return currentUser();
});

async function errorMessage(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as { error?: string; details?: { fieldErrors?: Record<string, string[] | undefined> } };
  const fields = Object.entries(body.details?.fieldErrors ?? {})
    .filter(([, messages]) => messages?.length)
    .map(([field, messages]) => `${field}: ${messages!.join(", ")}`);
  return fields.length ? `${body.error ?? "invalid request"} (${fields.join("; ")})` : (body.error ?? `request failed (${res.status})`);
}

type Tokens = Parameters<(typeof import("./auth.server"))["setSessionCookies"]>[0];

// What the sign-in form should do next: go in, or ask for the emailed code first.
export type LoginResult = { status: "ok"; user: SessionUser } | { status: "verify"; email: string };

export const login = createServerFn({ method: "POST" })
  .validator((d: { email: string; password: string }) => d)
  .handler(async ({ data }): Promise<LoginResult> => {
    const server = await import("./auth.server");
    server.assertSameOrigin();
    const res = await server.callAuth("/auth/login", data);
    if (res.status === 403) {
      const body = (await res.clone().json().catch(() => ({}))) as { code?: string };
      if (body.code === "email_not_verified") return { status: "verify", email: data.email };
    }
    if (!res.ok) throw new Error(await errorMessage(res));
    const tokens = (await res.json()) as Tokens;
    server.setSessionCookies(tokens);
    return { status: "ok", user: tokens.user };
  });

export interface Verification {
  email: string;
  codeSent: boolean;
  resendAfterSeconds: number;
}

// Creates the account (not yet usable) and has the code emailed. Nobody is signed in until the code is typed.
export const register = createServerFn({ method: "POST" })
  .validator((d: { email: string; password: string; name: string; role: "REQUESTER" | "RESOURCE_PROVIDER"; phone: string }) => d)
  .handler(async ({ data }): Promise<Verification> => {
    const server = await import("./auth.server");
    server.assertSameOrigin();
    const res = await server.callAuth("/auth/register", data);
    if (!res.ok) throw new Error(await errorMessage(res));
    const body = (await res.json()) as { verification: { codeSent: boolean; resendAfterSeconds: number } };
    return { email: data.email, codeSent: body.verification.codeSent, resendAfterSeconds: body.verification.resendAfterSeconds };
  });

// Checks the code; if right, the account is activated and the user is signed in (cookies are set here).
export const verifyEmail = createServerFn({ method: "POST" })
  .validator((d: { email: string; code: string }) => d)
  .handler(async ({ data }): Promise<SessionUser> => {
    const server = await import("./auth.server");
    server.assertSameOrigin();
    const res = await server.callAuth("/auth/verify", data);
    if (!res.ok) throw new Error(await errorMessage(res));
    const tokens = (await res.json()) as Tokens;
    server.setSessionCookies(tokens);
    return tokens.user;
  });

export const resendCode = createServerFn({ method: "POST" })
  .validator((d: { email: string }) => d)
  .handler(async ({ data }): Promise<{ resendAfterSeconds: number }> => {
    const server = await import("./auth.server");
    server.assertSameOrigin();
    const res = await server.callAuth("/auth/resend", data);
    if (!res.ok) throw new Error(await errorMessage(res));
    return (await res.json()) as { resendAfterSeconds: number };
  });

// Emails a password reset code. The answer is the same whether or not the account exists.
export const forgotPassword = createServerFn({ method: "POST" })
  .validator((d: { email: string }) => d)
  .handler(async ({ data }): Promise<{ resendAfterSeconds: number }> => {
    const server = await import("./auth.server");
    server.assertSameOrigin();
    const res = await server.callAuth("/auth/forgot", data);
    if (!res.ok) throw new Error(await errorMessage(res));
    return (await res.json()) as { resendAfterSeconds: number };
  });

export const resetPassword = createServerFn({ method: "POST" })
  .validator((d: { email: string; code: string; password: string }) => d)
  .handler(async ({ data }): Promise<void> => {
    const server = await import("./auth.server");
    server.assertSameOrigin();
    const res = await server.callAuth("/auth/reset", data);
    if (!res.ok) throw new Error(await errorMessage(res));
    server.clearSessionCookies();
  });

// Ends the session on the server (its refresh token stops working), then clears the cookies.
export const logout = createServerFn({ method: "POST" }).handler(async (): Promise<void> => {
  const server = await import("./auth.server");
  server.assertSameOrigin();
  const { getCookie } = await import("@tanstack/react-start/server");
  const refreshToken = getCookie("er_refresh");
  if (refreshToken) await server.callAuth("/auth/logout", { refreshToken }).catch(() => {});
  server.clearSessionCookies();
});
