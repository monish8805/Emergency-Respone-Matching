// The one address every change is sent to, including changes saved while offline. It turns a saved
// action into the matching API call with the signed-in user's token; the backend does all checking.
import { createFileRoute } from "@tanstack/react-router";
import type { Action } from "../offline/sync";

interface Call {
  method: "POST" | "PUT";
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
}

const seg = encodeURIComponent;

function toCall(id: string, action: Action): Call | null {
  switch (action.kind) {
    case "createRequest":
      return { method: "POST", path: "/requests", body: action.body, headers: { "idempotency-key": id } };
    case "registerResource":
      return { method: "POST", path: "/resources", body: action.body, headers: { "idempotency-key": id } };
    case "requestStatus":
      return { method: "PUT", path: `/requests/${seg(action.id)}/status`, body: { status: action.status } };
    case "resourceStatus":
      return { method: "PUT", path: `/resources/${seg(action.id)}/status`, body: { status: action.status } };
    case "answer":
      if (action.answer !== "accept" && action.answer !== "reject") return null;
      return { method: "POST", path: `/assignments/${seg(action.requestId)}/${action.answer}`, body: { resourceId: action.resourceId } };
    case "assign":
      return { method: "POST", path: `/matching/${seg(action.requestId)}`, body: { resourceId: action.resourceId } };
    case "match":
      return { method: "POST", path: `/match/${seg(action.id)}` };
    default:
      return null;
  }
}

const reply = (status: number, body: unknown) => Response.json(body, { status });

export const Route = createFileRoute("/api/sync")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const { apiUrl, authedFetch, assertSameOrigin, NotSignedInError } = await import("../auth.server");
        // A page on another site cannot send this content type without permission it will not get.
        if (!request.headers.get("content-type")?.startsWith("application/json")) return reply(415, { error: "send application/json" });
        try {
          assertSameOrigin();
        } catch {
          return reply(403, { error: "Cross-site request refused" });
        }
        const input = (await request.json().catch(() => null)) as { id?: unknown; action?: Action } | null;
        const call = typeof input?.id === "string" && input.action ? toCall(input.id, input.action) : null;
        if (!call) return reply(400, { error: "unknown action" });
        try {
          const res = await authedFetch(`${apiUrl()}${call.path}`, {
            method: call.method,
            headers: { ...(call.body !== undefined ? { "content-type": "application/json" } : {}), ...call.headers },
            body: call.body !== undefined ? JSON.stringify(call.body) : undefined,
          });
          const data = (await res.json().catch(() => ({}))) as { error?: string; details?: { fieldErrors?: Record<string, string[]> } };
          const fields = Object.entries(data.details?.fieldErrors ?? {}).map(([f, m]) => `${f}: ${m.join(", ")}`);
          return reply(res.status, res.ok || !fields.length ? data : { error: `${data.error} (${fields.join("; ")})` });
        } catch (err) {
          if (err instanceof NotSignedInError) return reply(401, { error: err.message });
          return reply(503, { error: "the service is unreachable, this will be retried" });
        }
      },
    },
  },
});
