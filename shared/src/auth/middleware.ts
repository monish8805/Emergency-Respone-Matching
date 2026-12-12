import type express from "express";
import { AuthError, type TokenVerifier } from "./tokens";
import type { Principal } from "./roles";
import { can, type Action, type Target } from "./policy";

// Express glue. The verified principal travels in res.locals.

export const principalOf = (res: express.Response): Principal => {
  const principal = res.locals.principal as Principal | undefined;
  if (!principal) throw new AuthError(401, "authentication required"); // a route forgot authenticate()
  return principal;
};

export function bearerToken(req: express.Request): string | null {
  const header = req.header("authorization");
  if (!header) return null;
  const [scheme, token, ...rest] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && token && rest.length === 0 ? token : null;
}

// Requires a valid access token and puts the principal on res.locals.
export function authenticate(verify: TokenVerifier): express.RequestHandler {
  return async (req, res, next) => {
    try {
      const token = bearerToken(req);
      if (!token) throw new AuthError(401, "authentication required", "missing_token");
      res.locals.principal = await verify(token);
      next();
    } catch (err) {
      next(err);
    }
  };
}

// Requires that the caller may perform `action` (for actions that do not depend on a record).
export function requirePermission(action: Action): express.RequestHandler {
  return (_req, res, next) => {
    try {
      if (!can(principalOf(res), action)) throw new AuthError(403, "you are not allowed to do this", "forbidden");
      next();
    } catch (err) {
      next(err);
    }
  };
}

// For actions on a specific record: throws 403 unless allowed.
export function assertCan(res: express.Response, action: Action, target?: Target): Principal {
  const principal = principalOf(res);
  if (!can(principal, action, target)) throw new AuthError(403, "you are not allowed to do this", "forbidden");
  return principal;
}

// Turns AuthError into 401/403 responses. Use as the first error handler.
export function authErrorHandler(): express.ErrorRequestHandler {
  return (err, _req, res, next) => {
    if (!(err instanceof AuthError)) return next(err);
    if (err.status === 401) res.set("www-authenticate", `Bearer error="${err.code}"`);
    res.status(err.status).json({ error: err.message, code: err.code });
  };
}
