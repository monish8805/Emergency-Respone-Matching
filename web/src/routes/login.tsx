import { useEffect, useState, type FormEvent } from "react";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { getSession, login, register, resendCode, verifyEmail } from "../auth";

export const Route = createFileRoute("/login")({
  // Someone who is already signed in has no use for this page.
  beforeLoad: async () => {
    if (await getSession()) throw redirect({ to: "/" });
  },
  component: LoginPage,
});

type Mode = "login" | "register" | "verify";

function LoginPage() {
  const navigate = useNavigate();
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<"REQUESTER" | "RESOURCE_PROVIDER">("REQUESTER");
  const [code, setCode] = useState("");
  const [info, setInfo] = useState<string | null>(null);
  // Seconds until another code may be requested.
  const [wait, setWait] = useState(0);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  // The cookies are set by the time any of these succeed; a full load makes every guard see them.
  const enter = () => navigate({ to: "/", reloadDocument: true });

  const signIn = useMutation({
    mutationFn: () => login({ data: { email, password, phone } }),
    onSuccess: (result) => {
      if (result.status === "ok") return enter();
      setInfo("Your email address is not confirmed yet. Enter the code we sent you, or ask for a new one.");
      setMode("verify");
    },
  });
  const signUp = useMutation({
    mutationFn: () => register({ data: { email, password, name, role, phone } }),
    onSuccess: (v) => {
      setInfo(v.codeSent ? `We emailed a 6-digit code to ${v.email}.` : "We could not send the email. Press “Send a new code” to try again.");
      setWait(v.resendAfterSeconds);
      setMode("verify");
    },
  });
  const confirm = useMutation({ mutationFn: () => verifyEmail({ data: { email, code } }), onSuccess: enter });
  const resend = useMutation({
    mutationFn: () => resendCode({ data: { email } }),
    onSuccess: (r) => {
      setInfo(`If a code was due, it is on its way to ${email}.`);
      setWait(r.resendAfterSeconds);
    },
  });

  const active = mode === "login" ? signIn : mode === "register" ? signUp : confirm;
  const switchTo = (next: Mode) => {
    signIn.reset();
    signUp.reset();
    confirm.reset();
    resend.reset();
    setInfo(null);
    setMode(next);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    active.mutate();
  };

  return (
    <main>
      <h1>Emergency Response Matching</h1>
      <section>
        <h2>{mode === "login" ? "Sign in" : mode === "register" ? "Create an account" : "Confirm your email"}</h2>
        <form onSubmit={submit} className="stack">
          {mode === "verify" ? (
            <>
              {info && <div className="banner ok">{info}</div>}
              <label>
                6-digit code
                <input
                  value={code}
                  onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="\d{6}"
                  maxLength={6}
                  placeholder="123456"
                  required
                  autoFocus
                />
                <small>The code is valid for 10 minutes. Check the spam folder if you cannot find it.</small>
              </label>
            </>
          ) : (
            <>
              {mode === "register" && (
                <>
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
                </>
              )}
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
                <small>With the country code. {mode === "login" ? "The number you registered with." : "You will need it every time you sign in."}</small>
              </label>
              <label>
                Password
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={mode === "register" ? 10 : 1}
                  maxLength={128}
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                />
                {mode === "register" && <small>At least 10 characters.</small>}
              </label>
            </>
          )}
          {active.error && <div className="banner error">{active.error.message}</div>}
          {resend.error && <div className="banner error">{resend.error.message}</div>}
          <button type="submit" disabled={active.isPending}>
            {active.isPending ? "Please wait…" : mode === "login" ? "Sign in" : mode === "register" ? "Create account" : "Verify and continue"}
          </button>
        </form>
        {mode === "verify" ? (
          <p>
            <button type="button" className="link" disabled={wait > 0 || resend.isPending} onClick={() => resend.mutate()}>
              {wait > 0 ? `Send a new code (wait ${wait}s)` : "Send a new code"}
            </button>
            {" · "}
            <button type="button" className="link" onClick={() => switchTo("login")}>
              Back to sign in
            </button>
          </p>
        ) : (
          <p>
            {mode === "login" ? "No account yet? " : "Already registered? "}
            <button type="button" className="link" onClick={() => switchTo(mode === "login" ? "register" : "login")}>
              {mode === "login" ? "Create one" : "Sign in"}
            </button>
          </p>
        )}
      </section>
    </main>
  );
}
