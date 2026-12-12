import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

// Seconds until another code may be requested, counting down.
export function useCountdown() {
  const [wait, setWait] = useState(0);
  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);
  return [wait, setWait] as const;
}

interface Props {
  title: string;
  info: string | null;
  error: string | null;
  code: string;
  onCode: (code: string) => void;
  onSubmit: () => void;
  submitLabel: string;
  pending: boolean;
  wait: number;
  onResend: () => void;
  resending: boolean;
  onClose: () => void;
  // Extra fields shown under the code (the new password, when resetting).
  children?: ReactNode;
}

// The popup where the emailed code is typed. It is open for as long as it is rendered.
export function OtpDialog(props: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    props.onSubmit();
  };

  return (
    <dialog
      ref={ref}
      aria-labelledby="otp-title"
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
    >
      <form onSubmit={submit}>
        <h2 id="otp-title">{props.title}</h2>
        {props.info && <div className="banner ok">{props.info}</div>}
        <label>
          6-digit code
          <input
            className="code"
            value={props.code}
            onChange={(e) => props.onCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            required
            autoFocus
          />
          <small>The code is valid for 10 minutes. Check the spam folder if you cannot find it.</small>
        </label>
        {props.children}
        {props.error && <div className="banner error">{props.error}</div>}
        <button type="submit" disabled={props.pending}>
          {props.pending ? "Please wait…" : props.submitLabel}
        </button>
        <p className="actions">
          <button type="button" className="link" disabled={props.wait > 0 || props.resending} onClick={props.onResend}>
            {props.wait > 0 ? `Resend code (wait ${props.wait}s)` : "Resend code"}
          </button>
          <button type="button" className="link" onClick={props.onClose}>
            Close
          </button>
        </p>
      </form>
    </dialog>
  );
}
