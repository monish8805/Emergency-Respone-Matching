import { useState, type FormEvent } from "react";
import { Link, createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { getSession, register, resendCode, verifyEmail } from "../auth";
import { OtpDialog, useCountdown } from "../components/OtpDialog";

export const Route = createFileRoute("/signup")({
  beforeLoad: async () => {
    if (await getSession()) throw redirect({ to: "/" });
  },
  component: SignupPage,
});

function SignupPage() {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [role, setRole] = useState<"REQUESTER" | "RESOURCE_PROVIDER">("REQUESTER");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [info, setInfo] = useState<string | null>(null);
  // The address of the account that was created and still needs its code.
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [popup, setPopup] = useState(false);
  const [wait, setWait] = useCountdown();

  const signUp = useMutation({
    mutationFn: () => register({ data: { email, password, name, role, phone } }),
    onSuccess: (v) => {
      setInfo(v.codeSent ? `We emailed a 6-digit code to ${v.email}.` : "We could not send the email. Press “Resend code” to try again.");
      setWait(v.resendAfterSeconds);
      setSentTo(v.email);
      setPopup(true);
    },
  });
  const confirm = useMutation({
    mutationFn: () => verifyEmail({ data: { email: sentTo!, code } }),
    // A full load makes every guard see the new cookies.
    onSuccess: () => navigate({ to: "/", reloadDocument: true }),
  });
  const resend = useMutation({
    mutationFn: () => resendCode({ data: { email: sentTo! } }),
    onSuccess: (r) => {
      setInfo(`If a code was due, it is on its way to ${sentTo}.`);
      setWait(r.resendAfterSeconds);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    signUp.mutate();
  };

  return (
    <main className="narrow">
      <h1>Emergency Response Matching</h1>
      <section>
        <h2>Create an account</h2>
        {sentTo ? (
          <p>
            Your account for {sentTo} is waiting for its code.{" "}
            <button type="button" className="link" onClick={() => setPopup(true)}>
              Enter the code
            </button>
          </p>
        ) : (
          <form onSubmit={submit} className="stack">
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} autoComplete="name" />
            </label>
            <label>
              I am a
              <select value={role} onChange={(e) => setRole(e.target.value as typeof role)}>
                <option value="REQUESTER">Requester (I need help)</option>
                <option value="RESOURCE_PROVIDER">Resource provider (I can help)</option>
              </select>
            </label>
            <label>
              Email
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
            </label>
            <label>
              Phone number
              <input
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                required
                placeholder="+919876543210"
                autoComplete="tel"
                maxLength={32}
              />
              <small>With the country code.</small>
            </label>
            <label>
              Password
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
            {signUp.error && <div className="banner error">{signUp.error.message}</div>}
            <button type="submit" disabled={signUp.isPending}>
              {signUp.isPending ? "Please wait…" : "Create account"}
            </button>
          </form>
        )}
        <p>
          Already registered? <Link to="/login">Sign in</Link>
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
