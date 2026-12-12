// Server-only: this file runs on the web server, never in the browser (import it with `await import()`
// inside a server function).
//
// The browser never sees a token. Sign-in puts the access and refresh tokens in HttpOnly cookies, and
// every server function reads them from there and calls the backend with `Authorization: Bearer`.
// Script running in the page (including injected script) cannot read the cookies, and nothing is kept
// in LocalStorage or IndexedDB.
import { deleteCookie, getCookie, getRequestHeader, getRequestIP, setCookie } from "@tanstack/react-start/server";

const ACCESS_COOKIE = "er_access";
const REFRESH_COOKIE = "er_refresh";
const REFRESH_COOKIE_SECONDS = 7 * 24 * 3600;

const authUrl = () => process.env.AUTH_URL ?? "http://localhost:3008";
const apiUrl = () => process.env.API_URL ?? "http://localhost:3005";
// Cookies carry the Secure flag unless COOKIE_SECURE=false (plain http during development).
const secure = () => process.env.COOKIE_SECURE !== "false";

export type Role = "ADMIN" | "REQUESTER" | "RESOURCE_PROVIDER";
export interface SessionUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  status: "ACTIVE" | "SUSPENDED";
}

interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  user: SessionUser;
}

// Thrown when there is no valid session; the UI sends the user to the sign-in page.
export class NotSignedInError extends Error {
  constructor(message = "Not signed in") {
    super(message);
  }
}

export function setSessionCookies(tokens: TokenSet): void {
  const base = { httpOnly: true, secure: secure(), path: "/" } as const;
  setCookie(ACCESS_COOKIE, tokens.accessToken, { ...base, sameSite: "lax", maxAge: tokens.expiresIn });
  // Strict: the refresh token is never sent along with a request that starts on another site.
  setCookie(REFRESH_COOKIE, tokens.refreshToken, { ...base, sameSite: "strict", maxAge: REFRESH_COOKIE_SECONDS });
}

export function clearSessionCookies(): void {
  deleteCookie(ACCESS_COOKIE, { path: "/" });
  deleteCookie(REFRESH_COOKIE, { path: "/" });
}

// Refuses a state-changing call that was started from another site. SameSite already keeps the
// cookies off such calls; this is the second line.
export function assertSameOrigin(): void {
  const origin = getRequestHeader("origin");
  const host = getRequestHeader("host");
  if (!origin || !host) return;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new Error("Cross-site request refused");
  }
  if (originHost !== host) throw new Error("Cross-site request refused");
}

// The auth service sees this server as its client, so the address it rate-limits on is the one we
// forward (when it trusts one: see TRUST_PROXY there).
export async function callAuth(path: string, body?: unknown, accessToken?: string): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  const ip = getRequestIP();
  if (ip) headers["x-forwarded-for"] = ip;
  try {
    return await fetch(`${authUrl()}${path}`, {
      method: body === undefined && accessToken ? "GET" : "POST",
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("The sign-in service is unreachable");
  }
}

// ---- refreshing ----
// Several server functions can run at once for one page load, all holding the same (expired) cookies.
// Only one may use the refresh token: the backend rotates it on every use, and a second use would
// look like token theft. Concurrent callers share one refresh, and its result stays available for a
// few seconds for callers whose cookies were read before it finished.
const inflight = new Map<string, Promise<TokenSet | "retry" | null>>();
const recent = new Map<string, { result: TokenSet | "retry" | null; at: number }>();
const RECENT_MS = 15_000;

async function refreshTokens(refreshToken: string): Promise<TokenSet | "retry" | null> {
  const now = Date.now();
  for (const [key, value] of recent) if (now - value.at > RECENT_MS) recent.delete(key);
  const done = recent.get(refreshToken);
  if (done) return done.result;
  let pending = inflight.get(refreshToken);
  if (!pending) {
    pending = (async () => {
      const res = await callAuth("/auth/refresh", { refreshToken });
      // 409 means another web server instance just rotated this token: its cookies are the valid ones.
      const result = res.ok ? ((await res.json()) as TokenSet) : res.status === 409 ? "retry" : null;
      recent.set(refreshToken, { result, at: Date.now() });
      return result;
    })().finally(() => inflight.delete(refreshToken));
    inflight.set(refreshToken, pending);
  }
  return pending;
}

// A usable access token for this request: the cookie's, or a fresh one obtained with the refresh cookie.
async function accessToken(): Promise<string> {
  const current = getCookie(ACCESS_COOKIE);
  if (current) return current;
  return renewSession();
}

async function renewSession(): Promise<string> {
  const refresh = getCookie(REFRESH_COOKIE);
  if (!refresh) throw new NotSignedInError();
  const result = await refreshTokens(refresh);
  if (result === "retry") throw new Error("Your session was just renewed in another tab, please try again");
  if (!result) {
    clearSessionCookies();
    throw new NotSignedInError("Your session has ended, please sign in again");
  }
  setSessionCookies(result);
  return result.accessToken;
}

// Calls `url` with the user's access token. If the backend says the token is no longer good, renews
// the session once and tries again.
export async function authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const send = async (token: string) =>
    fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${token}` } });
  let res = await send(await accessToken());
  if (res.status === 401) res = await send(await renewSession());
  if (res.status === 401) throw new NotSignedInError("Your session has ended, please sign in again");
  return res;
}

// The signed-in user, or null.
export async function currentUser(): Promise<SessionUser | null> {
  if (!getCookie(ACCESS_COOKIE) && !getCookie(REFRESH_COOKIE)) return null;
  try {
    const res = await authedFetch(`${authUrl()}/auth/me`);
    if (!res.ok) return null;
    return ((await res.json()) as { user: SessionUser }).user;
  } catch (err) {
    if (err instanceof NotSignedInError) return null;
    throw err;
  }
}

export async function requireUser(): Promise<SessionUser> {
  const user = await currentUser();
  if (!user) throw new NotSignedInError();
  return user;
}

export { apiUrl, authUrl };
