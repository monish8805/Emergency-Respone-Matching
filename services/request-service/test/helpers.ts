import type { IncomingMessage, ServerResponse } from "node:http";
import type express from "express";
import { AuthError, type Principal, type Role, type TokenVerifier } from "@emergency/shared";
import { createRequestApp, type RequestAppDeps } from "../src/app";

// Tests do not mint real JWTs (that is covered in auth-service and jwt.test.ts). A test token is
// "test:<ROLE>:<userId>"; the verifier turns it into the same Principal a real token would give.
export const testVerify: TokenVerifier = async (token) => {
  const [prefix, role, sub] = token.split(":");
  if (prefix !== "test" || !role || !sub) throw new AuthError(401, "invalid token", "invalid_token");
  return { sub, role: role as Role, sid: `session-${sub}` } satisfies Principal;
};

export const bearer = (role: Role, sub: string) => `Bearer test:${role}:${sub}`;

// For the older tests, which check the request lifecycle, validation and idempotency rather than
// who may do what: every call is made as a sensible default actor unless the test sets its own
// Authorization header. Requests are created by a requester, resources by a provider, and
// everything else (request status changes, listing) by an administrator.
export function asDefaultActor(app: express.Express) {
  return (req: IncomingMessage, res: ServerResponse) => {
    if (!req.headers.authorization) {
      const creating = req.method === "POST";
      const path = (req.url ?? "").split("?")[0];
      if (creating && path === "/requests") req.headers.authorization = bearer("REQUESTER", "requester-1");
      else if (creating && path === "/resources") req.headers.authorization = bearer("RESOURCE_PROVIDER", "provider-1");
      // Only the owner of a resource may change it (an administrator may not), and provider-1 owns them all here.
      else if (req.method === "PUT" && path.startsWith("/resources/")) req.headers.authorization = bearer("RESOURCE_PROVIDER", "provider-1");
      else req.headers.authorization = bearer("ADMIN", "admin-1");
    }
    app(req as express.Request, res as express.Response);
  };
}

export const createTestApp = (deps: Omit<RequestAppDeps, "verify">) =>
  asDefaultActor(createRequestApp({ ...deps, verify: testVerify }));
