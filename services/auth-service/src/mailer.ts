// Sends the one-time code. Two implementations:
//   BrevoMailer    the real thing (Brevo transactional email API)
//   ConsoleMailer  development only: prints the code to this service's log instead of sending it.
//                  It must be chosen explicitly (EMAIL_PROVIDER=console); there is no silent fallback.

export interface OtpMessage {
  to: { email: string; name: string };
  code: string;
  validMinutes: number;
}

export interface Mailer {
  sendOtp(message: OtpMessage): Promise<void>;
}

export class MailerError extends Error {}

export interface BrevoOptions {
  apiKey: string;
  sender: { email: string; name: string };
  endpoint?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class BrevoMailer implements Mailer {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: BrevoOptions) {
    this.endpoint = options.endpoint ?? "https://api.brevo.com/v3/smtp/email";
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async sendOtp({ to, code, validMinutes }: OtpMessage): Promise<void> {
    const text =
      `Your Emergency Response verification code is ${code}.\n\n` +
      `It is valid for ${validMinutes} minutes. If you did not create an account, ignore this email.`;
    const html =
      `<p>Your Emergency Response verification code is:</p>` +
      `<p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p>` +
      `<p>It is valid for ${validMinutes} minutes. If you did not create an account, you can ignore this email.</p>`;
    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "api-key": this.options.apiKey, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          sender: this.options.sender,
          to: [{ email: to.email, name: to.name }],
          subject: "Your verification code",
          textContent: text,
          htmlContent: html,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new MailerError(`Brevo is unreachable: ${String(err)}`);
    }
    if (!res.ok) {
      // The body names the problem (bad key, unverified sender, no credits). It goes to the log only,
      // never to the user, and never includes the code or the key.
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new MailerError(`Brevo refused the email (${res.status}): ${detail}`);
    }
  }
}

export class ConsoleMailer implements Mailer {
  constructor(private readonly log: (line: string) => void = console.log) {}
  async sendOtp({ to, code, validMinutes }: OtpMessage): Promise<void> {
    this.log(`[DEV EMAIL] verification code for ${to.email}: ${code} (valid ${validMinutes} min). Not sent: EMAIL_PROVIDER=console`);
  }
}
