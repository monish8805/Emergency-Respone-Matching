import { useState } from "react";
import { HeadContent, Outlet, Scripts, createRootRoute } from "@tanstack/react-router";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import appCss from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Emergency Response Matching" },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "icon", href: "/icon.svg", type: "image/svg+xml" },
    ],
  }),
  component: RootComponent,
});

function RootComponent() {
  // Every failed action or data load is also printed in the browser console (F12 > Console).
  const [queryClient] = useState(() => {
    const report = (what: string, error: Error) => {
      console.error(`[app] ${what} failed: ${error.message}`);
      // The session ran out: go and sign in again (saved, unsent changes stay on the device).
      const signedOut = /not signed in|session has ended/i.test(error.message);
      if (signedOut && !["/login", "/signup", "/forgot-password"].includes(location.pathname)) location.assign("/login");
    };
    return new QueryClient({
      // "always": run while offline too, so that saved copies can be shown and changes queued.
      defaultOptions: { queries: { networkMode: "always" }, mutations: { networkMode: "always" } },
      mutationCache: new MutationCache({ onError: (error) => report("action", error) }),
      queryCache: new QueryCache({ onError: (error, query) => report(`loading ${String(query.queryKey[0])}`, error) }),
    });
  });
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <QueryClientProvider client={queryClient}>
          <Outlet />
        </QueryClientProvider>
        <Scripts />
      </body>
    </html>
  );
}
