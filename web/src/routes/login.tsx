import { useState, type FormEvent } from "react";
import { Link, createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { getSession, login, resendCode, verifyEmail } from "../auth";
import { OtpDialog, useCountdown } from "../components/OtpDialog";

export const Route = createFileRoute("/login")({
  // Set after a password reset, to say that it worked.
  validateSearch: (search: Record<string, unknown>): { reset?: boolean } => (search.reset ? { reset: true } : {}),
  // Someone who is already signed in has no use for this page.
  beforeLoad: async () => {
    if (await getSession()) throw redirect({ to: "/" });
  },
  component: LoginPage,
});

function LoginPage() {
  const navigate = useNavigate();
  const { reset } = Route.useSearch();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [info, setInfo] = useState<string | null>(null);
  const [popup, setPopup] = useState(false);
  const [wait, setWait] = useCountdown();

  // The cookies are set by the time these succeed; a full load makes every guard see them.
  const enter = () => navigate({ to: "/", reloadDocument: true });

  const confirm = useMutation({ mutationFn: () => verifyEmail({ data: { email, code } }), onSuccess: enter });
  const resend = useMutation({
    mutationFn: () => resendCode({ data: { email } }),
    onSuccess: (r) => {
      setInfo(`If a code was due, it is on its way to ${email}.`);
      setWait(r.resendAfterSeconds);
    },
  });
  const signIn = useMutation({
    mutationFn: () => login({ data: { email, password } }),
    onSuccess: (result) => {
      if (result.status === "ok") return enter();
      // Right password, unconfirmed address: send a code and ask for it.
      setCode("");
      setInfo("Your email address is not confirmed yet. Enter the code we email you.");
      setPopup(true);
      resend.mutate();
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    signIn.mutate();
  };

  return (
    <main className="narrow">
      <h1>Emergency Response Matching</h1>
      <section>
        <h2>Sign in</h2>
        {reset && <div className="banner ok">Your password was changed. Sign in with the new one.</div>}
        <form onSubmit={submit} className="stack">
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          </label>
          <label>
            Password
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              maxLength={128}
              autoComplete="current-password"
            />
          </label>
          {signIn.error && <div className="banner error">{signIn.error.message}</div>}
          <button type="submit" disabled={signIn.isPending}>
            {signIn.isPending ? "Please wait…" : "Sign in"}
          </button>
        </form>
        <p>
          <Link to="/forgot-password">Forgot password?</Link>
        </p>
        <p>
          No account yet? <Link to="/signup">Create one</Link>
        </p>
      </section>
      {popup && (
        <OtpDialog
          title="Confirm your email"
          info={info}
          error={confirm.error?.message ?? resend.error?.message ?? null}
          code={code}
          onCode={setCode}
          onSubmit={() => confirm.mutate()}
          submitLabel="Verify and continue"
          pending={confirm.isPending}
          wait={wait}
          onResend={() => {
            confirm.reset();
            resend.mutate();
          }}
          resending={resend.isPending}
          onClose={() => {
            confirm.reset();
            setPopup(false);
          }}
        />
      )}
    </main>
  );
}
