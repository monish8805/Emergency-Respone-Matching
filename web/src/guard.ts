// Which page a visitor may open. This only decides where to send someone: the backend checks every call.
import { isRedirect, redirect } from "@tanstack/react-router";
import { getSession } from "./auth";
import type { Role, SessionUser } from "./auth.server";
import { isOffline, rememberedUser } from "./offline/client";

export const HOME = { ADMIN: "/admin", REQUESTER: "/requester", RESOURCE_PROVIDER: "/provider" } as const;

export async function signedInUser(): Promise<SessionUser> {
  try {
    const user = await getSession();
    if (!user) throw redirect({ to: "/login" });
    return user;
  } catch (error) {
    if (isRedirect(error) || typeof window === "undefined" || !isOffline(error)) throw error;
    const user = rememberedUser();
    if (!user) throw error;
    return user;
  }
}

export async function userWithRole(role: Role): Promise<SessionUser> {
  const user = await signedInUser();
  if (user.role !== role) throw redirect({ to: HOME[user.role] });
  return user;
}
