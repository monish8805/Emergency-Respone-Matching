import { useEffect, type ReactNode } from "react";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { ROLE_LABEL, logout } from "../auth";
import type { SessionUser } from "../auth.server";
import { HOME } from "../guard";
import { CategoriesProvider } from "./categories";
import { toggleFullScreen, useFullScreen } from "./fullscreen";
import { discard, eraseLocalData, prepareOffline, rememberUser, rememberedUser, useOutbox } from "../offline/client";
import type { Action } from "../offline/sync";

function describe(action: Action): string {
  switch (action.kind) {
    case "createRequest":
      return `New ${action.body.type} request at ${action.body.location}`;
    case "registerResource":
      return `New ${action.body.type} resource at ${action.body.location}`;
    case "requestStatus":
      return `Set request to ${action.status}`;
    case "resourceStatus":
      return `Set resource to ${action.status}`;
    case "answer":
      return action.answer === "accept" ? "Accept assignment" : "Decline assignment";
    case "match":
      return "Look for a match";
  }
}

// Four corners pointing out to go full screen, in to leave it.
function FullScreenIcon({ exit }: { exit: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {exit ? (
        <path d="M9 3v4a2 2 0 0 1-2 2H3M15 3v4a2 2 0 0 0 2 2h4M9 21v-4a2 2 0 0 0-2-2H3M15 21v-4a2 2 0 0 1 2-2h4" />
      ) : (
        <path d="M3 9V5a2 2 0 0 1 2-2h4M21 9V5a2 2 0 0 0-2-2h-4M3 15v4a2 2 0 0 0 2 2h4M21 15v4a2 2 0 0 1-2 2h-4" />
      )}
    </svg>
  );
}

export function Layout({ user, children }: { user: SessionUser; children: ReactNode }) {
  const navigate = useNavigate();
  const router = useRouter();
  const full = useFullScreen();
  const { items, online } = useOutbox(user.id);
  const waiting = items.filter((i) => !i.error);
  const refused = items.filter((i) => i.error);

  useEffect(() => {
    void (async () => {
      // Someone else used this browser before: drop what they left.
      const before = rememberedUser();
      if (before && before.id !== user.id) await eraseLocalData();
      rememberUser(user);
      const pages = [HOME[user.role], "/feed", ...(user.role === "REQUESTER" ? (["/new-request"] as const) : user.role === "RESOURCE_PROVIDER" ? (["/assignments", "/new-resource"] as const) : (["/all-requests", "/all-resources", "/users", "/categories"] as const))];
      for (const to of pages) await router.preloadRoute({ to }).catch(() => {});
      await prepareOffline(pages);
    })().catch((error) => console.error(`[app] offline setup failed: ${String(error)}`));
    // Once per signed-in user, not on every navigation.
  }, [user.id, router]);

  const signOut = useMutation({
    mutationFn: async () => {
      if (waiting.length && !confirm(`${waiting.length} change(s) have not been sent and will be lost. Sign out anyway?`)) return false;
      await logout();
      await eraseLocalData();
      return true;
    },
    onSuccess: (done) => done && navigate({ to: "/login", reloadDocument: true }),
  });

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-row">
            <h1>Emergency Response Matching</h1>
            <span className="who">
              {user.name} · {ROLE_LABEL[user.role]}
              <button
                type="button"
                className="icon-btn"
                onClick={toggleFullScreen}
                title={full ? "Exit full screen (Esc)" : "Full screen"}
                aria-label={full ? "Exit full screen" : "Full screen"}
              >
                <FullScreenIcon exit={full} />
              </button>
              <button type="button" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
                Sign out
              </button>
            </span>
          </div>
          <nav>
            <Link to={HOME[user.role]}>Dashboard</Link>
            {user.role === "REQUESTER" && <Link to="/new-request">New request</Link>}
            {user.role === "RESOURCE_PROVIDER" && <Link to="/assignments">My assignments</Link>}
            {user.role === "RESOURCE_PROVIDER" && <Link to="/new-resource">Register resource</Link>}
            {user.role === "ADMIN" && (
              <>
                <Link to="/all-requests">Requests &amp; deliveries</Link>
                <Link to="/all-resources">Resources</Link>
                <Link to="/categories">Categories</Link>
                <Link to="/users">Users</Link>
                <Link to="/system">Live system</Link>
              </>
            )}
            <Link to="/feed">Public feed</Link>
          </nav>
        </div>
      </header>
      <main>
      {!online && <div className="banner warn">You are offline. What you do is saved on this device and sent when the connection returns.</div>}
      {signOut.error && <div className="banner error">Could not sign out: {signOut.error.message}</div>}
      {waiting.length > 0 && (
        <div className="banner warn">
          Waiting to be sent ({waiting.length}): {waiting.map((i) => describe(i.action)).join("; ")}
        </div>
      )}
      {refused.map((i) => (
        <div key={i.id} className="banner error">
          {describe(i.action)} was not accepted: {i.error}{" "}
          <button type="button" className="link" onClick={() => void discard(i.id)}>
            Dismiss
          </button>
        </div>
      ))}
      <CategoriesProvider userId={user.id}>{children}</CategoriesProvider>
      </main>
    </>
  );
}
