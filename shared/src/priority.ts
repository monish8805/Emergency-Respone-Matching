import type { EmergencyRequest, Severity } from "./types";

// Who is served first: severity plus waiting time. One point per minute waited, and each severity
// level is worth an hour, so an old LOW request eventually overtakes a new CRITICAL one.
const SEVERITY_POINTS: Record<Severity, number> = { CRITICAL: 180, HIGH: 120, MEDIUM: 60, LOW: 0 };

export const priority = (r: EmergencyRequest, now = Date.now()): number =>
  SEVERITY_POINTS[r.severity ?? "MEDIUM"] + Math.max(0, now - Date.parse(r.createdAt)) / 60_000;

export const byPriority = (now = Date.now()) => (a: EmergencyRequest, b: EmergencyRequest) =>
  priority(b, now) - priority(a, now) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
