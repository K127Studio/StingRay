import { useEffect, useState } from "react";
import { Badge, Box, Button, Checkbox, Code, Fieldset, Input, Paragraph, Select, Switch, Text } from "@dem-ui/core/base";
import { DataTable } from "@dem-ui/core/functional";
import { FlaskConical, RefreshCw, Save, ShieldCheck, ShieldOff } from "lucide-react";
import { api } from "../lib/api";
import { CodeForm, EnrolmentInfo, METHOD_LABEL, MethodPicker, RecoveryCodes, type Enrolment, type TwoFactorMethod } from "../lib/twofactor";
import { fmtDate, Loading, Panel, useAction, useAsync } from "../lib/ui";
import { SecretField, type SecretInput } from "./EmailSettings";

const POLICIES = [
  { value: "off", label: "Off: nobody is asked for a second step" },
  { value: "optional", label: "Optional: each user may turn it on" },
  { value: "admins", label: "Required for admins" },
  { value: "everyone", label: "Required for everyone" },
];

export function SecuritySettings() {
  const { data, reload } = useAsync(() => api.get("/system/security"), []);
  const email = useAsync(() => api.get("/system/email"), []);
  const [cfg, setCfg] = useState<any>(null);
  const [secret, setSecret] = useState<SecretInput>({ action: "keep" });
  const act = useAction();
  useEffect(() => {
    if (data) {
      setCfg(structuredClone(data.config));
      setSecret({ action: "keep" });
    }
  }, [data]);
  if (!cfg) return <Loading />;
  const emailReady = email.data ? email.data.config.problems.length === 0 : false;
  const tf = cfg.twoFactor;
  const logs = cfg.logs;
  const setTf = (p: any) => setCfg({ ...cfg, twoFactor: { ...tf, ...p } });
  const setLogs = (p: any) => setCfg({ ...cfg, logs: { ...logs, ...p } });
  const setStorage = (p: any) => setLogs({ storage: { ...logs.storage, ...p } });
  const save = async () => {
    const res = await act(() => api.put("/system/security", { twoFactor: tf, logs: { enabled: logs.enabled, driver: logs.driver, includeContent: logs.includeContent, storage: logs.storage }, secretAccessKey: secret }), "Security settings saved");
    if (res) reload();
    return res;
  };
  const test = async () => {
    if (!(await save())) return;
    const res: any = await act(() => api.post("/system/security/logs/test"));
    if (res) act(async () => res, `Test log written to ${res.where}`);
  };
  const saveBtn = <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save}>Save</Button>;

  return (
    <Box className="flex flex-col gap-6">
      <Panel title="Two-factor authentication" subtitle="A second step after the password (and after OAuth sign-in)" actions={saveBtn}>
        <Box className="flex flex-col gap-5">
          <Select label="Policy" value={tf.policy} options={POLICIES} onChange={(v) => setTf({ policy: v })} />
          <Fieldset legend="Allowed methods" className="flex flex-col gap-3">
            <Checkbox checked={tf.methods.totp} onChange={(v) => setTf({ methods: { ...tf.methods, totp: v } })} label="Authenticator app (Google Authenticator, 1Password, Authy…) with QR code" />
            <Box className="flex flex-wrap items-center gap-2">
              <Checkbox checked={tf.methods.email} disabled={!emailReady && !tf.methods.email} onChange={(v) => setTf({ methods: { ...tf.methods, email: v } })} label="Code by email" />
              {!emailReady && <Badge variant="warning">Configure email first (Settings → Email)</Badge>}
            </Box>
          </Fieldset>
          <Box className="max-w-sm">
            <Input label="Issuer shown in the app" value={tf.issuer} onChange={(v) => setTf({ issuer: v })} />
          </Box>
          <Paragraph size="xs" isMuted className="leading-relaxed">
            Required users without 2FA enrol at their next sign-in. Each enrolment gives 10 one-time recovery codes. Lost device: Roles &amp; users → Reset 2FA. If no method is
            available (for example email-only while email is off), sign-in falls back to the password so nobody is locked out.
          </Paragraph>
        </Box>
      </Panel>

      <Panel title="Activity log" subtitle="One JSON line per sensitive operation: sign-ins, 2FA, every admin change. Secrets are never written." actions={saveBtn}>
        <Box className="flex flex-col gap-5">
          <Switch checked={logs.enabled} onChange={(v) => setLogs({ enabled: v })} label="Write the activity log" description={logs.enabled ? "On" : "Off: nothing is recorded"} />
          <Select
            label="Destination"
            value={logs.driver}
            onChange={(v) => setLogs({ driver: v })}
            options={[
              { value: "local", label: "Local filesystem (data/logs)" },
              { value: "s3", label: "Amazon S3 (or any S3-compatible storage)" },
              { value: "r2", label: "Cloudflare R2" },
            ]}
          />
          {logs.driver !== "local" && (
            <Box className="grid items-start gap-4 md:grid-cols-2">
              <Input label="Endpoint" value={logs.storage.endpoint} placeholder={logs.driver === "r2" ? "https://<account>.r2.cloudflarestorage.com" : "https://s3.eu-west-1.amazonaws.com"} onChange={(v) => setStorage({ endpoint: v })} />
              <Input label="Region" value={logs.storage.region} placeholder="auto" onChange={(v) => setStorage({ region: v })} />
              <Input label="Bucket" value={logs.storage.bucket} placeholder="stingray-logs" description="A private bucket, not the public media one" onChange={(v) => setStorage({ bucket: v })} />
              <Input label="Folder" value={logs.storage.prefix} placeholder="logs" onChange={(v) => setStorage({ prefix: v })} />
              <Input label="Access key ID" value={logs.storage.accessKeyId} onChange={(v) => setStorage({ accessKeyId: v })} />
              <SecretField label="Secret access key" env="LOGS_S3_SECRET_ACCESS_KEY" state={logs.secretAccessKey} value={secret} onChange={setSecret} />
            </Box>
          )}
          <Box className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="secondary" icon={<FlaskConical className="h-4 w-4" />} onClick={test}>
              Save &amp; write a test entry
            </Button>
            <Text size="xs" isMuted>
              {logs.driver === "local" ? "One file per day: data/logs/YYYY-MM-DD.log" : "Batched every few seconds into <folder>/YYYY-MM-DD/<time>.jsonl"}
            </Text>
          </Box>
        </Box>
      </Panel>

      <RecentLog />
    </Box>
  );
}

/** The signed-in admin's own 2FA. */
export function MyTwoFactor() {
  const { data: st, reload } = useAsync(() => api.get("/auth/2fa"), []);
  const [setup, setSetup] = useState<(Enrolment & { challenge: string }) | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [disabling, setDisabling] = useState(false);
  const act = useAction();
  if (!st) return null;

  const begin = async (method: TwoFactorMethod) => {
    const res: any = await act(() => api.post("/auth/2fa/setup", { method }));
    if (res) setSetup(res);
  };
  const verify = async (code: string) => {
    const res: any = await act(() => api.post("/auth/2fa/verify", { challenge: setup!.challenge, code }), "Two-factor authentication is on");
    if (res) {
      setSetup(null);
      setCodes(res.recoveryCodes);
      reload();
    }
  };

  return (
    <Panel
      title="Your account"
      subtitle={st.enabled ? `On · ${METHOD_LABEL[st.method as TwoFactorMethod]} since ${fmtDate(st.enabledAt)} · ${st.recoveryCodesLeft} recovery codes left` : st.required ? "Required for your role: you will enrol at next sign-in" : "Two-factor authentication is off for you"}
      actions={st.enabled ? <Badge variant="success">2FA on</Badge> : <Badge>2FA off</Badge>}
    >
      <Box className="flex flex-col gap-4">
        {codes && <RecoveryCodes codes={codes} />}
        {!st.enabled && !setup && st.policy !== "off" && (st.availableMethods.length ? <MethodPicker methods={st.availableMethods} onPick={begin} /> : <Paragraph size="sm" isMuted>No method is available.</Paragraph>)}
        {!st.enabled && st.policy === "off" && <Paragraph size="sm" isMuted>Two-factor authentication is switched off by the policy above.</Paragraph>}
        {setup && (
          <Box className="flex flex-col gap-4">
            <EnrolmentInfo e={setup} />
            <CodeForm onSubmit={verify} />
            <Button size="sm" variant="ghost" className="self-start" onClick={() => setSetup(null)}>
              Cancel
            </Button>
          </Box>
        )}
        {st.enabled && !codes && (
          <Box className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" icon={<RefreshCw className="h-4 w-4" />} onClick={async () => {
              const res: any = await act(() => api.post("/auth/2fa/recovery-codes"), "New recovery codes: the old ones no longer work");
              if (res) {
                setCodes(res.recoveryCodes);
                reload();
              }
            }}>
              New recovery codes
            </Button>
            {!st.required && (
              <Button size="sm" variant="danger" icon={<ShieldOff className="h-4 w-4" />} onClick={() => setDisabling((d) => !d)}>
                Turn off
              </Button>
            )}
          </Box>
        )}
        {disabling && (
          <CodeForm
            recovery
            onSubmit={async (code) => {
              if (await act(() => api.post("/auth/2fa/disable", { code }), "Two-factor authentication is off")) {
                setDisabling(false);
                reload();
              }
            }}
          />
        )}
      </Box>
    </Panel>
  );
}

function RecentLog() {
  const { data, reload } = useAsync(() => api.get("/system/security/logs"), []);
  const rows = data?.entries ?? [];
  return (
    <Panel
      title="Recent activity"
      subtitle={data?.status?.lastError ? `Last upload failed: ${data.status.lastError.message}` : "The last 200 entries since the server started"}
      actions={<Button size="sm" variant="ghost" icon={<RefreshCw className="h-4 w-4" />} onClick={reload}>Refresh</Button>}
    >
      {rows.length === 0 ? (
        <Box className="flex items-center gap-2 text-sm text-foreground-muted">
          <ShieldCheck className="h-4 w-4" /> Nothing recorded yet. Turn the log on to start.
        </Box>
      ) : (
        <DataTable
          data={rows.slice(0, 50)}
          keyExtractor={(r: any) => r.at + r.action}
          density="compact"
          columns={[
            { key: "at", header: "Time", render: (r: any) => <Text className="whitespace-nowrap">{fmtDate(r.at)}</Text> },
            { key: "action", header: "Action", render: (r: any) => <Code size="xs">{r.action}</Code> },
            { key: "actor", header: "By", render: (r: any) => (r.source === "extension" ? <Text title="Said by an extension: Stingray has not checked who it was">{r.actor} · extension</Text> : r.actor) },
            { key: "ip", header: "IP" },
            { key: "details", header: "Details", render: (r: any) => <Text size="xs" isMuted>{r.details ? Object.entries(r.details).map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`).join(" ") : ""}</Text> },
          ]}
        />
      )}
    </Panel>
  );
}
