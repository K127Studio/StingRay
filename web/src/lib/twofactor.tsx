import { useState } from "react";
import { FormNote } from "@dem-ui/core/ui";
import { Box, Button, Card, Code, Form, Heading, Input, Paragraph, Text } from "@dem-ui/core/base";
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
    <Box className="grid gap-3 sm:grid-cols-2">
      {methods.map((m) => (
        <Button key={m} variant="tile" size="tile" disabled={busy} onClick={() => onPick(m)} className="flex-row items-start gap-3 rounded-control">
          {m === "totp" ? <Smartphone className="mt-0.5 h-5 w-5 shrink-0 text-accent" /> : <Mail className="mt-0.5 h-5 w-5 shrink-0 text-accent" />}
          <Box>
            <Paragraph size="sm" weight="medium">
              {METHOD_LABEL[m]}
            </Paragraph>
            <Paragraph size="xs" isMuted className="mt-0.5">
              {m === "totp" ? "Google Authenticator, 1Password, Authy… scan a QR code" : "A 6-digit code is emailed at each sign-in"}
            </Paragraph>
          </Box>
        </Button>
      ))}
    </Box>
  );
}

/** QR + manual key for an authenticator app, or where the email code went. */
export function EnrolmentInfo({ e }: { e: Enrolment }) {
  if (e.method === "email") return <Paragraph size="sm" isMuted>We sent a 6-digit code to <Text className="text-foreground">{e.sentTo}</Text>.</Paragraph>;
  return (
    <Box className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
      {/* SVG generated server-side by the qrcode library from the otpauth:// link. */}
      <Box className="h-44 w-44 shrink-0 rounded-lg bg-white p-2 [&_svg]:h-full [&_svg]:w-full" dangerouslySetInnerHTML={{ __html: e.qr ?? "" }} />
      <Box className="flex min-w-0 flex-col gap-2 text-sm text-foreground-muted">
        <Text>Scan the QR code with your authenticator app, then type the 6-digit code it shows.</Text>
        <Text>Can't scan? Enter this key by hand:</Text>
        <Code isMono size="xs" isBlock className="break-all whitespace-normal px-2 py-1">{e.key?.replace(/(.{4})/g, "$1 ").trim()}</Code>
      </Box>
    </Box>
  );
}

/** Code input + verify button; also accepts a recovery code when allowed. */
export function CodeForm({ onSubmit, busy, recovery, onResend }: { onSubmit: (code: string) => void; busy?: boolean; recovery?: boolean; onResend?: () => void }) {
  const [code, setCode] = useState("");
  return (
    <Form
      className="gap-3"
      onSubmit={(ev) => {
        ev.preventDefault();
        if (code.trim()) onSubmit(code.trim());
      }}
    >
      <Input label={recovery ? "Code (or a recovery code)" : "Code"} value={code} onChange={setCode} placeholder="123456" autoComplete="one-time-code" inputMode={recovery ? "text" : "numeric"} autoFocus />
      <Box className="flex flex-wrap items-center gap-3">
        <Button type="submit" isLoading={busy} icon={<KeyRound className="h-4 w-4" />}>
          Verify
        </Button>
        {onResend && (
          <Button variant="text" size="text" onClick={onResend}>
            Send a new code
          </Button>
        )}
      </Box>
    </Form>
  );
}

/** Shown once after enrolment: the recovery codes. */
export function RecoveryCodes({ codes }: { codes: string[] }) {
  return (
    <Box className="flex flex-col gap-3">
      <Paragraph size="sm" isMuted>Save these recovery codes somewhere safe. Each one signs you in once if you lose your device. They will not be shown again.</Paragraph>
      <Box className="grid grid-cols-2 gap-2 rounded-lg border border-border bg-foreground/[0.03] p-3 font-mono text-sm text-foreground">
        {codes.map((c) => (
          <Text key={c}>{c}</Text>
        ))}
      </Box>
      <Button size="sm" variant="secondary" className="self-start" onClick={() => navigator.clipboard?.writeText(codes.join("\n"))}>
        Copy codes
      </Button>
    </Box>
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
    <Box className="flex min-h-dvh items-center justify-center p-4">
      <Card variant="glass" className="w-full max-w-md bg-surface/80 p-6 sm:p-8">
        <Box className="mb-6">{logo}</Box>
        <Heading level={1} size="xl" weight="semibold" className="text-foreground">{title}</Heading>
        <Paragraph size="sm" isMuted className="mt-1 mb-6">{subtitle}</Paragraph>
        <Box className="flex flex-col gap-5">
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
          {error && <FormNote tone="danger">{error}</FormNote>}
          {!done && (
            <Button variant="text" size="text" className="self-start" onClick={onCancel}>
              ← Back to sign in
            </Button>
          )}
        </Box>
      </Card>
    </Box>
  );
}
