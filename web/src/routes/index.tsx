import { createFileRoute, redirect } from "@tanstack/react-router";
import { HOME, signedInUser } from "../guard";

// Sends each role to its own dashboard.
export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    throw redirect({ to: HOME[(await signedInUser()).role] });
  },
});
