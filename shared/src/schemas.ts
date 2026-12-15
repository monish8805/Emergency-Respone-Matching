import { z } from "zod";
import { REQUEST_STATUSES, RESOURCE_STATUSES, SEVERITIES } from "./types";
import { parseCoordinates } from "./geo";
import { MAX_LABEL, isCategorySlug } from "./categories";

// A location is valid coordinates ("12.97, 77.59") or a zone name made of letters, digits, spaces
// and . ' _ - that starts with a letter. Anything that merely looks like coordinates but is out of
// range ("91, 10") or that has no letters at all ("123", "!!!") is rejected, so it can never be
// stored as a zone name nobody will match.
export const ZONE_NAME = /^\p{L}[\p{L}\p{N} ._'-]{0,59}$/u;

export function locationProblem(text: string): string | null {
  if (parseCoordinates(text)) return null;
  if (!/\p{L}/u.test(text)) {
    return "must be a zone name or valid coordinates: latitude -90 to 90, longitude -180 to 180";
  }
  if (!ZONE_NAME.test(text)) {
    return "a zone name starts with a letter, uses letters, digits, spaces and . ' _ -, and has at most 60 characters";
  }
  return null;
}

export const locationSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .superRefine((text, ctx) => {
    const problem = locationProblem(text);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

export const createRequestSchema = z.object({
  // Whether the category exists and is still offered is checked by the route, which has the store.
  type: z.string().refine(isCategorySlug, "not a valid category"),
  location: locationSchema,
  // A readable name for the location (for example from a map search); the location itself stays the
  // coordinates used for distance. Shown to people, never used for matching.
  place: z.string().trim().max(300).optional(),
  details: z.string().max(2000).default(""),
  severity: z.enum(SEVERITIES).default("MEDIUM"),
  quantity: z.number().int().min(1).max(100_000).default(1),
  peopleAffected: z.number().int().min(0).max(10_000_000).optional(),
});

export const createCategorySchema = z.object({
  label: z.string().trim().min(2).max(MAX_LABEL),
  description: z.string().trim().max(200).default(""),
});

export const requestStatusSchema = z.object({
  status: z.enum(REQUEST_STATUSES),
});

export const registerResourceSchema = z.object({
  // Whether the category exists and is still offered is checked by the route, which has the store.
  type: z.string().refine(isCategorySlug, "not a valid category"),
  location: locationSchema,
  // A readable name for the location (for example from a map search); the location itself stays the
  // coordinates used for distance. Shown to people, never used for matching.
  place: z.string().trim().max(300).optional(),
  availability: z.boolean().default(true),
  capacity: z.number().int().min(1).max(100_000).default(1),
});

export const resourceStatusSchema = z.object({
  status: z.enum(RESOURCE_STATUSES),
});

export const matchMessageSchema = z.object({
  requestId: z.string().min(1),
});
