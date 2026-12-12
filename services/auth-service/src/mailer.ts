// Sends the one-time code. Two implementations:
//   BrevoMailer    the real thing (Brevo transactional email API)
//   ConsoleMailer  development only: prints the code to this service's log instead of sending it.
//                  It must be chosen explicitly (EMAIL_PROVIDER=console); there is no silent fallback.

export interface OtpMessage {
  to: { email: string; name: string };
  code: string;
  validMinutes: number;
  // What the code is for; sign-up verification when left out.
  purpose?: "verify" | "reset";
}

export interface Mailer {
  sendOtp(message: OtpMessage): Promise<void>;
}

export interface Notice {
  to: { email: string; name: string };
  subject: string;
  text: string;
}

export interface NoticeMailer {
  sendNotice(notice: Notice): Promise<void>;
}

export class MailerError extends Error {}

export interface BrevoOptions {
  apiKey: string;
  sender: { email: string; name: string };
  endpoint?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class BrevoMailer implements Mailer, NoticeMailer {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: BrevoOptions) {
    this.endpoint = options.endpoint ?? "https://api.brevo.com/v3/smtp/email";
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async sendOtp({ to, code, validMinutes, purpose }: OtpMessage): Promise<void> {
    const reset = purpose === "reset";
    const kind = reset ? "password reset" : "verification";
    const ignore = reset ? "If you did not ask to reset your password" : "If you did not create an account";
    const text =
      `Your Emergency Response ${kind} code is ${code}.\n\n` +
      `It is valid for ${validMinutes} minutes. ${ignore}, ignore this email.`;
    const html =
      `<p>Your Emergency Response ${kind} code is:</p>` +
      `<p style="font-size:28px;font-weight:700;letter-spacing:6px">${code}</p>` +
      `<p>It is valid for ${validMinutes} minutes. ${ignore}, you can ignore this email.</p>`;
    await this.deliver({ to, subject: "Your verification code", textContent: text, htmlContent: html });
  }

  async sendNotice({ to, subject, text }: Notice): Promise<void> {
    await this.deliver({ to, subject, textContent: text });
  }

  private async deliver({ to, ...content }: { to: { email: string; name: string } } & Record<string, unknown>): Promise<void> {
    let res: Response;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "api-key": this.options.apiKey, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: this.options.sender, to: [{ email: to.email, name: to.name }], ...content }),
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

export class ConsoleMailer implements Mailer, NoticeMailer {
  constructor(private readonly log: (line: string) => void = console.log) {}
  async sendOtp({ to, code, validMinutes, purpose }: OtpMessage): Promise<void> {
    this.log(`[DEV EMAIL] ${purpose === "reset" ? "password reset" : "verification"} code for ${to.email}: ${code} (valid ${validMinutes} min). Not sent: EMAIL_PROVIDER=console`);
  }
  async sendNotice({ to, subject }: Notice): Promise<void> {
    this.log(`[DEV EMAIL] "${subject}" for ${to.email}. Not sent: EMAIL_PROVIDER=console`);
  }
}
