// Prints one JSON line for every request, which Logstash turns into searchable fields (see elk/).
// Only the method, path, status, duration and error text are printed, never the request body, so passwords, codes and
// email addresses stay out of the log. A handler may set res.locals.reason to add a detail that is
// useful in the log but must not be told to the caller.
import type { RequestHandler } from "express";

export function logRequests(service: string): RequestHandler {
  return (req, res, next) => {
    const { method, path } = req;
    const start = Date.now();
    let body: { error?: unknown; details?: { fieldErrors?: Record<string, string[] | undefined> } } | undefined;
    const json = res.json.bind(res);
    res.json = (value) => {
      body = value;
      return json(value);
    };
    res.on("finish", () => {
      const status = res.statusCode;
      if (path === "/health" && status < 400) return; // health checks would drown everything else
      const fields = Object.entries(body?.details?.fieldErrors ?? {})
        .map(([field, messages]) => `${field}: ${messages?.join(", ")}`)
        .join("; ");
      const detail = [fields, res.locals.reason].filter(Boolean).join("; ");
      const level = status >= 500 ? "error" : status >= 400 ? "warn" : "info";
      const errorText = status >= 400 ? String(body?.error ?? "request failed") : undefined;
      console.log(
        JSON.stringify({ level, service, method, path, status, durationMs: Date.now() - start, errorText, detail: detail || undefined }),
      );
    });
    next();
  };
}
