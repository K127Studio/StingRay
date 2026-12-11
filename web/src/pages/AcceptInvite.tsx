import { useEffect, useState } from "react";
import { Button, Card, CardContent, Input } from "@dem-ui/core/base";
import { api } from "../lib/api";
import { navigate } from "../lib/router";
import { Logo } from "../components/Logo";

/** /admin/accept-invite#token=…: the invited person chooses their password. */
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
    <div className="flex min-h-screen items-center justify-center p-4">
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col gap-5 py-8">
          <div className="flex flex-col items-center gap-3 text-center">
            <Logo />
            <div className="font-display text-xl font-semibold text-foreground">{done ? "You're all set" : "Accept your invitation"}</div>
            {info && !done && (
              <div className="text-sm text-foreground-muted">
                Choose a password for <strong className="text-foreground">{info.email}</strong> ({info.role}).
              </div>
            )}
          </div>
          {error && <div className="rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">{error}</div>}
          {done ? (
            <>
              <div className="text-center text-sm text-foreground-muted">Your password is saved. {info?.role === "admin" ? "Sign in to the admin panel." : "You can now sign in to the apps that use Stingray."}</div>
              {info?.role === "admin" && <Button onClick={() => navigate("/", true)}>Sign in</Button>}
            </>
          ) : (
            info && (
              <form
                className="flex flex-col gap-4"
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
              </form>
            )
          )}
        </CardContent>
      </Card>
    </div>
  );
}
