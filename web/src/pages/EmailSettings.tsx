import { useEffect, useState } from "react";
import { Badge, Box, Button, Card, Code, Input, Paragraph, Select, Switch } from "@dem-ui/core/base";
import { Save, Send } from "lucide-react";
import { api } from "../lib/api";
import { Loading, Panel, useAction, useAsync } from "../lib/ui";

export interface SecretState {
  stored: boolean;
  unreadable: boolean;
  fromEnv: boolean;
}
export type SecretInput = { action: "keep" } | { action: "replace"; value: string } | { action: "clear" };

/** A secret field: never shows the stored value; typing replaces it, "Remove" clears it on save. */
export function SecretField({ label, state, value, onChange, env, description }: { label: string; state?: SecretState; value: SecretInput; onChange: (v: SecretInput) => void; env?: string; description?: string }) {
  const typed = value.action === "replace" ? value.value : "";
  const placeholder =
    value.action === "clear" ? "Will be removed on save" : state?.unreadable ? "Stored but unreadable: enter it again" : state?.stored ? "Saved · type to replace" : state?.fromEnv ? `Using ${env} from the environment` : "";
  return (
    <Box className="flex flex-col gap-1.5">
      <Input label={label} type="password" autoComplete="new-password" value={typed} placeholder={placeholder} onChange={(v) => onChange(v ? { action: "replace", value: v } : { action: "keep" })} description={description} />
      {state?.stored && value.action !== "clear" && (
        <Button variant="text" size="text" className="self-start text-danger hover:text-danger hover:underline" onClick={() => onChange({ action: "clear" })}>
          Remove saved {label.toLowerCase()}
        </Button>
      )}
    </Box>
  );
}

interface Field {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  secret?: boolean;
  env?: string;
  options?: { value: string; label: string }[];
  optional?: boolean;
}
/** One of the companies a setting can use, with its form: see core/fieldsettings.ts. */
export interface Choice {
  id: string;
  label: string;
  summary: string;
  fields: Field[];
}

/** The form of a choice: plain fields, lists and secrets. */
export function ChoiceFields({ fields, values, states, secrets, onValue, onSecret }: { fields: Field[]; values: Record<string, string>; states?: Record<string, SecretState>; secrets?: Record<string, SecretInput>; onValue: (key: string, v: string) => void; onSecret: (key: string, v: SecretInput) => void }) {
  return (
    <Box className="grid items-start gap-4 md:grid-cols-2">
      {fields.map((f) => {
        const label = f.label + (f.optional ? " (optional)" : "");
        if (f.secret) return <SecretField key={f.key} label={label} env={f.env} description={f.hint} state={states?.[f.key]} value={secrets?.[f.key] ?? { action: "keep" }} onChange={(v) => onSecret(f.key, v)} />;
        if (f.options) return <Select key={f.key} label={label} value={values[f.key] ?? ""} options={f.options} onChange={(v) => onValue(f.key, v)} />;
        return <Input key={f.key} label={label} value={values[f.key] ?? ""} placeholder={f.placeholder} description={f.hint} onChange={(v) => onValue(f.key, v)} />;
      })}
    </Box>
  );
}

export function EmailSettings() {
  const { data, reload } = useAsync(() => api.get("/system/email"), []);
  const [cfg, setCfg] = useState<any>(null);
  const [secrets, setSecrets] = useState<Record<string, Record<string, SecretInput>>>({});
  const [to, setTo] = useState("");
  const act = useAction();
  useEffect(() => {
    if (data) {
      setCfg(structuredClone(data.config));
      setSecrets({});
    }
  }, [data]);
  if (!cfg) return <Loading />;
  const methods: Choice[] = data.methods;
  const senderFields: Field[] = data.senderFields;
  const method = methods.find((m) => m.id === cfg.method)!;

  const setField = (k: string, v: string) => setCfg((c: any) => ({ ...c, methods: { ...c.methods, [c.method]: { ...c.methods[c.method], [k]: v } } }));
  const setSecret = (k: string, v: SecretInput) => setSecrets((s) => ({ ...s, [cfg.method]: { ...s[cfg.method], [k]: v } }));
  const save = async () => {
    const res = await act(() => api.put("/system/email", { enabled: cfg.enabled, method: cfg.method, sender: cfg.sender, methods: cfg.methods, secrets }), "Email settings saved");
    if (res) reload();
  };
  const test = () => act(() => api.post("/system/email/test", { to: to || undefined }), `Test email sent${to ? ` to ${to}` : ""}`);

  return (
    <Box className="flex flex-col gap-6">
      <Panel
        title="Outgoing email"
        subtitle="Used for password resets, two-factor codes and test emails. Secrets are stored encrypted and never shown again."
        actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save}>Save</Button>}
      >
        <Box className="flex flex-col gap-5">
          <Box className="flex flex-wrap items-center justify-between gap-3">
            <Switch checked={!!cfg.enabled} onChange={(v) => setCfg({ ...cfg, enabled: v })} label="Send email" description={cfg.enabled ? "On: Stingray sends mail with the method below" : "Off: nothing is sent"} />
            {cfg.problems?.length ? (
              <Badge variant="warning">{cfg.problems[0]}</Badge>
            ) : (
              <Badge variant="success">Ready to send</Badge>
            )}
          </Box>
          <Select label="Sending method" value={cfg.method} options={methods.map((m) => ({ value: m.id, label: m.label }))} onChange={(v) => setCfg({ ...cfg, method: v })} />
          <Paragraph size="sm" isMuted>{method.summary}</Paragraph>
          <ChoiceFields fields={method.fields} values={cfg.methods[cfg.method]} states={cfg.secrets[cfg.method]} secrets={secrets[cfg.method]} onValue={setField} onSecret={setSecret} />
          {cfg.method === "google" && (
            <Card variant="inset" className="p-3">
              <Paragraph size="xs" isMuted className="leading-relaxed">
              Google Cloud console → APIs &amp; Services: enable the Gmail API, create an OAuth client (Web), then get a refresh token for the scope{" "}
              <Code className="text-foreground">https://www.googleapis.com/auth/gmail.send</Code> (for example with the OAuth 2.0 Playground, using your own client). No account password is stored.
            </Paragraph>
            </Card>
          )}
        </Box>
      </Panel>

      <Panel title="Sender" subtitle="Shared by every method">
        <Box className="grid items-start gap-4 md:grid-cols-3">
          {senderFields.map((f) => (
            <Input key={f.key} label={f.label + (f.optional ? " (optional)" : "")} value={cfg.sender[f.key] ?? ""} placeholder={f.placeholder} onChange={(v) => setCfg({ ...cfg, sender: { ...cfg.sender, [f.key]: v } })} />
          ))}
        </Box>
      </Panel>

      <Panel title="Send a test" subtitle="Save first: the test uses the saved settings">
        <Box className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <Box className="min-w-0 flex-1">
            <Input label="Recipient" value={to} placeholder="Your own address when empty" onChange={setTo} />
          </Box>
          <Button variant="secondary" icon={<Send className="h-4 w-4" />} onClick={test}>
            Send test email
          </Button>
        </Box>
      </Panel>
    </Box>
  );
}

