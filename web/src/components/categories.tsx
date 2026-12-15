import { createContext, useContext, type ReactNode } from "react";
import { listCategories, type Category } from "../api";
import { useSaved } from "../offline/client";

// The categories, loaded once by Layout and shared by every page. `active` is what a form may offer;
// `all` also holds the removed ones, so history can still show their names.
interface CategoryList {
  all: Category[];
  active: Category[];
  loaded: boolean;
  label: (slug: string) => string;
}

const readable = (slug: string) => slug.charAt(0).toUpperCase() + slug.slice(1).replace(/_/g, " ");
const empty: CategoryList = { all: [], active: [], loaded: false, label: readable };
const Context = createContext<CategoryList>(empty);

export function CategoriesProvider({ userId, children }: { userId: string; children: ReactNode }) {
  // Kept on the device like every list, so the forms still have their options offline.
  const categories = useSaved(userId, ["categories"], () => listCategories());
  const all = categories.data?.items ?? [];
  const value: CategoryList = {
    all,
    active: all.filter((c) => c.active),
    loaded: categories.data !== undefined,
    label: (slug) => all.find((c) => c.slug === slug)?.label ?? readable(slug),
  };
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export const useCategories = () => useContext(Context);
