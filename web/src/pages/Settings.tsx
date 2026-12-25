import { useEffect, useState } from "react";
import { FormNote, TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Card, Code, Fieldset, Input, Select, Switch, Text } from "@dem-ui/core/base";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { Download, Plus, Save, Trash2 } from "lucide-react";
import { useAccess } from "../lib/access";
import { api, download } from "../lib/api";
import { Loading, Panel, useAction, useAsync } from "../lib/ui";
import { DatabaseSettings } from "./DatabaseSettings";
import { PaginationSettingsPanel } from "./PaginationSettings";
import { EmailSettings, SecretField, type SecretInput } from "./EmailSettings";
import { MyTwoFactor, SecuritySettings } from "./SecuritySettings";
import { AiSettings } from "./AiSettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { BackupSettings } from "./BackupSettings";

export function SettingsPage() {
  const access = useAccess();
  const settings = access.canView("settings");
  const { data, reload } = useAsync(() => (settings ? api.get("/system/settings") : Promise.resolve(null)), []);
  const [s, setS] = useState<any>(null);
  const act = useAction();
  useEffect(() => data && setS(structuredClone(data.settings)), [data]);
  if (settings && !s) return <Loading />;
  const save = async (key: string) => (await act(() => api.put(`/system/settings/${key}`, s[key]), "Settings saved")) && reload();
  const patch = (key: string, value: any) => setS((x: any) => ({ ...x, [key]: { ...x[key], ...value } }));

  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Settings" />
      {access.level("settings") === "read" && <FormNote>View only: your role can look at these settings, not change them.</FormNote>}
      <Tabs defaultValue={settings ? "auth" : "account"} variant="enclosed">
        <TabsList>
          <TabsTrigger value="account">My account</TabsTrigger>
          {settings && <TabsTrigger value="auth">Sign-in</TabsTrigger>}
          {settings && <TabsTrigger value="rate">Rate limiting</TabsTrigger>}
          {settings && <TabsTrigger value="pagination">Pagination</TabsTrigger>}
          {settings && <TabsTrigger value="database">Database</TabsTrigger>}
          {settings && <TabsTrigger value="storage">Storage</TabsTrigger>}
          {access.canView("backups") && <TabsTrigger value="backups">Backups</TabsTrigger>}
          {settings && <TabsTrigger value="email">Email</TabsTrigger>}
          {settings && <TabsTrigger value="ai">AI</TabsTrigger>}
          {settings && <TabsTrigger value="security">Security</TabsTrigger>}
          {settings && <TabsTrigger value="appearance">Appearance</TabsTrigger>}
          {access.canView("schema") && <TabsTrigger value="sdk">SDK & types</TabsTrigger>}
        </TabsList>

        <TabsContent value="account">
          <MyTwoFactor />
        </TabsContent>

        {settings && s && (
          <TabsContent value="auth">
            <Box className="flex flex-col gap-6">
              <OAuthProviders s={s} setS={setS} presets={data.oauthPresets} callback={data.oauthCallback} onSave={() => save("auth")} />
            </Box>
          </TabsContent>
        )}

        {settings && s && (
          <TabsContent value="rate">
            <RateLimits s={s} setS={setS} onSave={() => save("rateLimit")} />
          </TabsContent>
        )}

        {settings && s && (
          <TabsContent value="pagination">
            <PaginationSettingsPanel />
          </TabsContent>
        )}

        {settings && s && (
          <TabsContent value="database">
            <DatabaseSettings />
          </TabsContent>
        )}

        <TabsContent value="backups">
          <BackupSettings />
        </TabsContent>

        {settings && s && (
          <TabsContent value="email">
            <EmailSettings />
          </TabsContent>
        )}

        {settings && s && (
          <TabsContent value="ai">
            <AiSettings />
          </TabsContent>
        )}

        {settings && s && (
          <TabsContent value="security">
            <SecuritySettings />
          </TabsContent>
        )}

        {settings && s && (
          <TabsContent value="appearance">
            <AppearanceSettings />
          </TabsContent>
        )}

        {settings && s && (
          <TabsContent value="storage">
            <Panel title="Storage adapter" subtitle="Existing files stay on the driver they were uploaded with" actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={() => save("storage")}>Save</Button>}>
              <Box className="flex flex-col gap-4">
                <Box className="w-full sm:w-72">
                  <Select label="Driver" value={s.storage.driver} onChange={(v) => patch("storage", { driver: v })} options={[{ value: "local", label: "Local filesystem (data/media)" }, { value: "s3", label: "Amazon S3" }, { value: "r2", label: "Cloudflare R2" }]} />
                </Box>
                {s.storage.driver !== "local" && (
                  <Box className="grid gap-4 md:grid-cols-2">
                    {(["endpoint", "region", "bucket", "accessKeyId"] as const).map((k) => (
                      <Input key={k} label={k} value={s.storage.s3?.[k] ?? ""} placeholder={k === "endpoint" ? (s.storage.driver === "r2" ? "https://<account>.r2.cloudflarestorage.com" : "https://s3.eu-west-1.amazonaws.com") : ""} onChange={(v) => patch("storage", { s3: { ...s.storage.s3, [k]: v } })} />
                    ))}
                    <SecretField label="Secret access key" state={s.storage.secret} value={secretInput(s.storage.s3?.secretAccessKey)} onChange={(v) => patch("storage", { s3: { ...s.storage.s3, secretAccessKey: secretValue(v) } })} />
                  </Box>
                )}
              </Box>
            </Panel>
          </TabsContent>
        )}

        <TabsContent value="sdk">
          <Sdk />
        </TabsContent>
      </Tabs>
    </Box>
  );
}

/** In the settings a secret travels as text: empty keeps the stored one, null removes it. */
const secretInput = (v: string | null | undefined): SecretInput => (v === null ? { action: "clear" } : v ? { action: "replace", value: v } : { action: "keep" });
const secretValue = (v: SecretInput) => (v.action === "clear" ? null : v.action === "replace" ? v.value : "");

function OAuthProviders({ s, setS, presets, callback, onSave }: { s: any; setS: (f: any) => void; presets: Record<string, any>; callback: string; onSave: () => void }) {
  const providers: Record<string, any> = s.auth.oauthProviders ?? {};
  const [name, setName] = useState("github");
  const set = (p: string, v: any) => setS((x: any) => ({ ...x, auth: { ...x.auth, oauthProviders: { ...x.auth.oauthProviders, [p]: v } } }));
  return (
    <Panel title="OAuth2 providers" subtitle={<Text className="break-all">Signs in people who already have a Stingray account with that email. Callback: {callback}</Text>} actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={onSave}>Save</Button>}>
      <Box className="flex flex-col gap-4">
        {Object.entries(providers).map(([p, cfg]) => (
          <Card key={p} variant="inset" className="p-4">
            <Box className="mb-3 flex items-center justify-between">
              <Text weight="medium" className="flex items-center gap-2 text-foreground">
                {p} {presets[p] && <Badge>preset</Badge>}
              </Text>
              <Box className="flex items-center gap-3">
                <Switch size="sm" checked={cfg.enabled !== false} onChange={(v) => set(p, { ...cfg, enabled: v })} aria-label="Enabled" />
                <Button size="icon" variant="ghost" aria-label="Remove" icon={<Trash2 className="h-4 w-4" />} onClick={() => setS((x: any) => { const o = { ...x.auth.oauthProviders }; delete o[p]; return { ...x, auth: { ...x.auth, oauthProviders: o } }; })} />
              </Box>
            </Box>
            <Box className="grid gap-3 md:grid-cols-2">
              <Input size="sm" label="Client ID" value={cfg.clientId ?? ""} onChange={(v) => set(p, { ...cfg, clientId: v })} />
              <SecretField label="Client secret" state={cfg.secret} value={secretInput(cfg.clientSecret)} onChange={(v) => set(p, { ...cfg, clientSecret: secretValue(v) })} />
              {!presets[p] && (["authorizeUrl", "tokenUrl", "userInfoUrl", "scope"] as const).map((k) => <Input key={k} size="sm" label={k} value={cfg[k] ?? ""} onChange={(v) => set(p, { ...cfg, [k]: v })} />)}
            </Box>
          </Card>
        ))}
        <Box className="flex flex-col gap-1.5">
          <Box className="flex items-end gap-2">
            <Box className="min-w-0 flex-1 sm:w-56 sm:flex-none">
              <Input size="sm" label="Add provider" value={name} onChange={(v) => setName(v.replace(/[^a-z0-9_-]/gi, "").toLowerCase())} />
            </Box>
            <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} disabled={!name || !!providers[name]} onClick={() => set(name, { clientId: "", clientSecret: "", enabled: true })}>
              Add
            </Button>
          </Box>
          <Text size="xs" isMuted>github, google or a custom name</Text>
        </Box>
      </Box>
    </Panel>
  );
}

function RateLimits({ s, setS, onSave }: { s: any; setS: (f: any) => void; onSave: () => void }) {
  const r = s.rateLimit;
  const set = (v: any) => setS((x: any) => ({ ...x, rateLimit: { ...x.rateLimit, ...v } }));
  const [ep, setEp] = useState("POST /api/posts/query");
  const endpoints: Record<string, any> = r.endpoints ?? {};
  return (
    <Panel title="Rate limiting" subtitle="Precedence: API key → endpoint → role → default. Admins are never limited." actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={onSave}>Save</Button>}>
      <Box className="flex flex-col gap-5">
        <Switch checked={!!r.enabled} onChange={(v) => set({ enabled: v })} label="Enabled" />
        <Box className="grid gap-4 md:grid-cols-2">
          <Input label="Default: requests" type="number" value={String(r.default?.max ?? 300)} onChange={(v) => set({ default: { ...r.default, max: Number(v) } })} />
          <Input label="Default: window (ms)" type="number" value={String(r.default?.windowMs ?? 60000)} onChange={(v) => set({ default: { ...r.default, windowMs: Number(v) } })} />
        </Box>
        <Fieldset legend="Per endpoint" className="flex flex-col gap-2">
          {Object.entries(endpoints).map(([k, v]: any) => (
            <Box key={k} className="grid grid-cols-[minmax(0,1fr)_120px_140px_auto] items-end gap-2">
              <Code isTruncated size="sm" className="pb-2 text-foreground">{k}</Code>
              <Input size="sm" label="max" type="number" value={String(v.max)} onChange={(x) => set({ endpoints: { ...endpoints, [k]: { ...v, max: Number(x) } } })} />
              <Input size="sm" label="ms" type="number" value={String(v.windowMs)} onChange={(x) => set({ endpoints: { ...endpoints, [k]: { ...v, windowMs: Number(x) } } })} />
              <Button size="icon-sm" variant="ghost" aria-label="Remove" icon={<Trash2 className="h-4 w-4" />} onClick={() => { const o = { ...endpoints }; delete o[k]; set({ endpoints: o }); }} />
            </Box>
          ))}
          <Box className="flex flex-col gap-1.5">
            <Box className="flex items-end gap-2">
              <Box className="min-w-0 flex-1 sm:w-80 sm:flex-none">
                <Input size="sm" aria-label="Endpoint" value={ep} onChange={setEp} />
              </Box>
              <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => set({ endpoints: { ...endpoints, [ep]: { max: 60, windowMs: 60000 } } })}>
                Add
              </Button>
            </Box>
            <Text size="xs" isMuted>METHOD /path (numeric ids become :id)</Text>
          </Box>
        </Fieldset>
      </Box>
    </Panel>
  );
}

function Sdk() {
  const { data: types } = useAsync(() => api.text("/system/sdk/types.ts"), []);
  const act = useAction();
  return (
    <Panel
      title="TypeScript SDK"
      subtitle="Model interfaces + typed client (query, CRUD, bulk, GraphQL, realtime)"
      actions={
        <Box className="flex gap-2">
          <Button size="sm" variant="secondary" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download("/system/sdk/types.ts", "stingray.types.ts"))}>
            Types only
          </Button>
          <Button size="sm" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download("/system/sdk/client.ts", "stingray.client.ts"))}>
            Full client
          </Button>
        </Box>
      }
    >
      <Code isBlock className="max-h-[520px]">{`// Usage\nimport { StingrayClient } from "./stingray.client";\nconst sr = new StingrayClient({ baseUrl: "http://localhost:4000", apiKey: "sr_…" });\nconst { data } = await sr.query("posts", { where: { status: { _eq: "published" } }, include: { author: true } });\n\n${types ?? ""}`}</Code>
    </Panel>
  );
}
