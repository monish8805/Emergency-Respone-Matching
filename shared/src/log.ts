// Prints one readable console line for every request that ends in an error (status 400 or above).
// Only the method, path and error text are printed, never the request body, so passwords, codes and
// email addresses stay out of the log. A handler may set res.locals.reason to add a detail that is
// useful in the log but must not be told to the caller.
import type { RequestHandler } from "express";

export function logErrors(service: string): RequestHandler {
  return (req, res, next) => {
    const { method, path } = req;
    let body: { error?: unknown; details?: { fieldErrors?: Record<string, string[] | undefined> } } | undefined;
    const json = res.json.bind(res);
    res.json = (value) => {
      body = value;
      return json(value);
    };
    res.on("finish", () => {
      if (res.statusCode < 400) return;
      const fields = Object.entries(body?.details?.fieldErrors ?? {})
        .map(([field, messages]) => `${field}: ${messages?.join(", ")}`)
        .join("; ");
      const detail = [fields, res.locals.reason].filter(Boolean).join("; ");
      const line = `[${service}] ERROR ${res.statusCode} ${method} ${path} - ${body?.error ?? "request failed"}${detail ? ` (${detail})` : ""}`;
      console.error(line);
    });
    next();
  };
}
