import { useState } from "react";
import { Button, Input } from "@dem-ui/core/base";
import { KeyRound, Mail, Smartphone } from "lucide-react";
import { api } from "./api";

export type TwoFactorMethod = "totp" | "email";

export interface Enrolment {
  method: TwoFactorMethod;
  /** TOTP: QR (SVG markup from the server), otpauth link and the key to type by hand. */
  qr?: string;
  uri?: string;
  key?: string;
  /** Email: the masked address the code went to. */
  sentTo?: string;
}

export const METHOD_LABEL: Record<TwoFactorMethod, string> = { totp: "Authenticator app", email: "Email code" };

/** Method buttons for enrolment. */
export function MethodPicker({ methods, onPick, busy }: { methods: TwoFactorMethod[]; onPick: (m: TwoFactorMethod) => void; busy?: boolean }) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {methods.map((m) => (
        <button
          key={m}
          type="button"
          disabled={busy}
          onClick={() => onPick(m)}
          className="flex items-start gap-3 rounded-lg border border-border bg-foreground/[0.03] p-4 text-left transition-colors hover:border-border-strong hover:bg-foreground/[0.06] disabled:opacity-50"
        >
          {m === "totp" ? <Smartphone className="mt-0.5 h-5 w-5 shrink-0 text-accent" /> : <Mail className="mt-0.5 h-5 w-5 shrink-0 text-accent" />}
          <span>
            <span className="block text-sm font-medium text-foreground">{METHOD_LABEL[m]}</span>
            <span className="mt-0.5 block text-xs text-foreground-muted">{m === "totp" ? "Google Authenticator, 1Password, Authy… scan a QR code" : "A 6-digit code is emailed at each sign-in"}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

/** QR + manual key for an authenticator app, or where the email code went. */
export function EnrolmentInfo({ e }: { e: Enrolment }) {
  if (e.method === "email") return <div className="text-sm text-foreground-muted">We sent a 6-digit code to <span className="text-foreground">{e.sentTo}</span>.</div>;
  return (
    <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
      {/* SVG generated server-side by the qrcode library from the otpauth:// link. */}
      <div className="h-44 w-44 shrink-0 rounded-lg bg-white p-2 [&_svg]:h-full [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: e.qr ?? "" }} />
      <div className="flex min-w-0 flex-col gap-2 text-sm text-foreground-muted">
        <span>Scan the QR code with your authenticator app, then type the 6-digit code it shows.</span>
        <span>Can't scan? Enter this key by hand:</span>
        <code className="break-all rounded-md border border-border bg-foreground/[0.04] px-2 py-1 font-mono text-xs text-foreground">{e.key?.replace(/(.{4})/g, "$1 ").trim()}</code>
      </div>
    </div>
  );
}

/** Code input + verify button; also accepts a recovery code when allowed. */
export function CodeForm({ onSubmit, busy, recovery, onResend }: { onSubmit: (code: string) => void; busy?: boolean; recovery?: boolean; onResend?: () => void }) {
  const [code, setCode] = useState("");
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (code.trim()) onSubmit(code.trim());
      }}
    >
      <Input label={recovery ? "Code (or a recovery code)" : "Code"} value={code} onChange={setCode} placeholder="123456" autoComplete="one-time-code" inputMode={recovery ? "text" : "numeric"} autoFocus />
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" isLoading={busy} icon={<KeyRound className="h-4 w-4" />}>
          Verify
        </Button>
        {onResend && (
          <button type="button" className="text-xs text-foreground-muted hover:text-foreground" onClick={onResend}>
            Send a new code
          </button>
        )}
      </div>
    </form>
  );
}

/** Shown once after enrolment: the recovery codes. */
export function RecoveryCodes({ codes }: { codes: string[] }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="text-sm text-foreground-muted">Save these recovery codes somewhere safe. Each one signs you in once if you lose your device. They will not be shown again.</div>
      <div className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-foreground/[0.03] p-3 font-mono text-sm text-foreground">
        {codes.map((c) => (
          <span key={c}>{c}</span>
        ))}
      </div>
      <Button size="sm" variant="secondary" className="self-start" onClick={() => navigator.clipboard?.writeText(codes.join("\n"))}>
        Copy codes
      </Button>
    </div>
  );
}

export const twoFactorApi = {
  start: (challenge: string, method: TwoFactorMethod) => api.post<Enrolment>("/auth/2fa/start", { challenge, method }),
  resend: (challenge: string) => api.post<{ sentTo: string }>("/auth/2fa/resend", { challenge }),
  verify: (challenge: string, code: string) => api.post<any>("/auth/2fa/verify", { challenge, code }),
};

export interface TwoFactorStepData {
  twoFactorRequired: true;
  challenge: string;
  enrol: boolean;
  method?: TwoFactorMethod;
  methods?: TwoFactorMethod[];
  sentTo?: string;
  emailError?: string;
}

/** The second sign-in step: code for enrolled users, or enrolment (method → QR/email → code). */
export function TwoFactorStep({ step, logo, onSession, onCancel }: { step: TwoFactorStepData; logo: React.ReactNode; onSession: (s: any) => void; onCancel: () => void }) {
  const [enrolment, setEnrolment] = useState<Enrolment | null>(step.enrol ? null : step.method === "email" ? { method: "email", sentTo: step.sentTo } : { method: "totp" });
  const [error, setError] = useState<string | null>(step.emailError ?? null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ session: any; codes: string[] } | null>(null);
  const run = async <T,>(fn: () => Promise<T>) => {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const pick = (m: TwoFactorMethod) => run(async () => setEnrolment(await twoFactorApi.start(step.challenge, m)));
  const verify = (code: string) =>
    run(async () => {
      const s = await twoFactorApi.verify(step.challenge, code);
      if (s.recoveryCodes?.length) setDone({ session: s, codes: s.recoveryCodes });
      else onSession(s);
    });

  const title = done ? "Two-factor authentication is on" : step.enrol ? "Set up two-factor authentication" : "Two-factor authentication";
  const subtitle = done
    ? "One last thing before you continue."
    : step.enrol
      ? "Your account needs a second step at sign-in."
      : enrolment?.method === "email"
        ? "Enter the code we emailed you."
        : "Enter the 6-digit code from your authenticator app.";

  return (
    <div className="flex min-h-dvh items-center justify-center p-4">
      <div className="w-full max-w-md rounded-(--ui-radius-card) border border-border bg-surface/80 p-6 shadow-(--ui-shadow-card) backdrop-blur-xl sm:p-8">
        <div className="mb-6">{logo}</div>
        <h1 className="font-display text-xl font-semibold text-foreground">{title}</h1>
        <p className="mt-1 mb-6 text-sm text-foreground-muted">{subtitle}</p>
        <div className="flex flex-col gap-5">
          {done ? (
            <>
              <RecoveryCodes codes={done.codes} />
              <Button onClick={() => onSession(done.session)}>Continue</Button>
            </>
          ) : (
            <>
              {step.enrol && !enrolment && <MethodPicker methods={step.methods ?? []} onPick={pick} busy={busy} />}
              {step.enrol && enrolment && <EnrolmentInfo e={enrolment} />}
              {enrolment && <CodeForm onSubmit={verify} busy={busy} recovery={!step.enrol} onResend={enrolment.method === "email" ? () => run(async () => setEnrolment({ method: "email", ...(await twoFactorApi.resend(step.challenge)) })) : undefined} />}
            </>
          )}
          {error && <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">{error}</div>}
          {!done && (
            <button type="button" className="self-start text-xs text-foreground-muted hover:text-foreground" onClick={onCancel}>
              ← Back to sign in
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
