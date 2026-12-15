import type { KeyValueStore } from "./store";

// Categories ("types") of requests and resources. They are data, not code: an administrator adds and
// removes them. Removing is a soft delete: the record stays with active=false, so every request and
// resource that used it still shows up in history, and the category can be restored. Only an active
// category can be chosen for something new.
export interface Category {
  slug: string; // the value stored in request.type / resource.type, never changes
  label: string; // what people read
  description?: string;
  active: boolean;
  createdAt: string;
  createdBy: string | null;
  retiredAt?: string;
}

export const CATEGORY_PREFIX = "category:";
export const categoryKey = (slug: string) => `${CATEGORY_PREFIX}${slug}`;

// No hyphen: a resource id is "<type>-<uuid>" and is split at the first "-" (see keys.ts).
export const SLUG = /^[a-z][a-z0-9_]{1,29}$/;
const RESERVED_SLUGS = new Set(["unknown"]);
export const MAX_CATEGORIES = 50;
export const MAX_LABEL = 40;

export const isCategorySlug = (text: string) => SLUG.test(text) && !RESERVED_SLUGS.has(text);

// "Blood Bank" -> "blood_bank". Returns null when nothing usable is left or the result is not a valid slug.
export function slugFromLabel(label: string): string | null {
  const slug = label
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return isCategorySlug(slug) ? slug : null;
}

export const DEFAULT_CATEGORIES: ReadonlyArray<Pick<Category, "slug" | "label">> = [
  { slug: "water", label: "Water" },
  { slug: "food", label: "Food" },
  { slug: "medicine", label: "Medicine" },
  { slug: "transportation", label: "Transportation" },
  { slug: "shelter", label: "Shelter" },
];

// Written once the starting categories exist, so one that an administrator later erases for good does
// not come back at the next start. (Not under "category:", so it is never listed as a category.)
const SEEDED = "categories-seeded";

// Creates the starting categories the first time. Create-only writes, so it is safe to run from several
// replicas at once and never overwrites a category an administrator has since changed or deleted.
export async function ensureDefaultCategories(store: KeyValueStore): Promise<void> {
  if (await store.get(SEEDED)) return;
  for (const { slug, label } of DEFAULT_CATEGORIES) {
    const category: Category = { slug, label, active: true, createdAt: new Date(0).toISOString(), createdBy: null };
    await store.cas(categoryKey(slug), null, category);
  }
  await store.cas(SEEDED, null, { at: new Date().toISOString() });
}

// Every category, removed ones included, active first and then by label.
export async function listCategories(store: KeyValueStore): Promise<Category[]> {
  const entries = await store.list<Category>(CATEGORY_PREFIX);
  return entries
    .map((e) => e.value)
    .sort((a, b) => Number(b.active) - Number(a.active) || a.label.localeCompare(b.label));
}
