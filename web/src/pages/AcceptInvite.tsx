import { useEffect, useState } from "react";
import { FormNote } from "@dem-ui/core/ui";
import { Box, Button, Card, CardContent, Form, Heading, Input, Paragraph, Strong } from "@dem-ui/core/base";
import { api } from "../lib/api";
import { navigate } from "../lib/router";
import { Logo } from "../components/Logo";

/** /stingray/accept-invite#token=…: the invited person chooses their password. */
export function AcceptInvite() {
  const [token] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get("token") ?? "");
  const [info, setInfo] = useState<{ email: string; role: string } | null>(null);
  const [error, setError] = useState<string>();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);

  useEffect(() => {
    // Keep the token out of the address bar (history, screenshots) once read.
    if (window.location.hash) history.replaceState(null, "", window.location.pathname);
    if (!token) return setError("This link is incomplete. Open the link from the invitation email again.");
    api.post<{ email: string; role: string }>("/auth/invite", { token }).then(setInfo, (e) => setError(e.message));
  }, []);

  const mismatch = confirm.length > 0 && confirm !== password;
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.post("/auth/accept-invite", { token, password });
      setDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col gap-5 py-8">
          <Box className="flex flex-col items-center gap-3 text-center">
            <Logo />
            <Heading level={1} size="xl">{done ? "You're all set" : "Accept your invitation"}</Heading>
            {info && !done && (
              <Paragraph size="sm" isMuted>
                Choose a password for <Strong className="text-foreground">{info.email}</Strong> ({info.role}).
              </Paragraph>
            )}
          </Box>
          {error && <FormNote tone="danger">{error}</FormNote>}
          {done ? (
            <>
              <Paragraph align="center" size="sm" isMuted>Your password is saved. {info?.role === "admin" ? "Sign in to the admin panel." : "You can now sign in to the apps that use Stingray."}</Paragraph>
              {info?.role === "admin" && <Button onClick={() => navigate("/", true)}>Sign in</Button>}
            </>
          ) : (
            info && (
              <Form
                onSubmit={(e) => {
                  e.preventDefault();
                  submit();
                }}
              >
                <Input label="Password" type="password" autoComplete="new-password" value={password} onChange={setPassword} description="At least 8 characters" autoFocus />
                <Input label="Repeat password" type="password" autoComplete="new-password" value={confirm} onChange={setConfirm} error={mismatch ? "The passwords don't match" : undefined} />
                <Button type="submit" isLoading={busy} disabled={password.length < 8 || password !== confirm}>
                  Set password
                </Button>
              </Form>
            )
          )}
        </CardContent>
      </Card>
    </Box>
  );
}
