import { useState, type FormEvent } from "react";
import { Link, createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { forgotPassword, getSession, resetPassword } from "../auth";
import { OtpDialog, useCountdown } from "../components/OtpDialog";

export const Route = createFileRoute("/forgot-password")({
  beforeLoad: async () => {
    if (await getSession()) throw redirect({ to: "/" });
  },
  component: ForgotPasswordPage,
});

function ForgotPasswordPage() {
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [popup, setPopup] = useState(false);
  const [wait, setWait] = useCountdown();

  const send = useMutation({
    mutationFn: () => forgotPassword({ data: { email } }),
    onSuccess: (r) => {
      setWait(r.resendAfterSeconds);
      setPopup(true);
    },
  });
  const save = useMutation({
    mutationFn: async () => {
      if (password !== again) throw new Error("The two passwords do not match");
      await resetPassword({ data: { email, code, password } });
    },
    onSuccess: () => navigate({ to: "/login", search: { reset: true } }),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    send.mutate();
  };

  return (
    <main className="narrow">
      <h1>Emergency Response Matching</h1>
      <section>
        <h2>Forgot password</h2>
        <form onSubmit={submit} className="stack">
          <label>
            Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
            <small>We will email a 6-digit code to reset your password.</small>
          </label>
          {send.error && !popup && <div className="banner error">{send.error.message}</div>}
          <button type="submit" disabled={send.isPending}>
            {send.isPending ? "Please wait…" : "Send code"}
          </button>
        </form>
        <p>
          <Link to="/login">Back to sign in</Link>
        </p>
      </section>
      {popup && (
        <OtpDialog
          title="Reset your password"
          info={`If ${email} has an account, a code is on its way.`}
          error={save.error?.message ?? send.error?.message ?? null}
          code={code}
          onCode={setCode}
          onSubmit={() => save.mutate()}
          submitLabel="Change password"
          pending={save.isPending}
          wait={wait}
          onResend={() => {
            save.reset();
            send.mutate();
          }}
          resending={send.isPending}
          onClose={() => {
            save.reset();
            setPopup(false);
          }}
        >
          <label>
            New password
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              minLength={10}
              maxLength={128}
              autoComplete="new-password"
            />
            <small>At least 10 characters.</small>
          </label>
          <label>
            New password again
            <input
              type="password"
              value={again}
              onChange={(e) => setAgain(e.target.value)}
              required
              minLength={10}
              maxLength={128}
              autoComplete="new-password"
            />
          </label>
        </OtpDialog>
      )}
    </main>
  );
}
