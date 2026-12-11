import { useEffect, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Input, Select, Switch } from "@dem-ui/core/base";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { Download, Plus, Save, Trash2 } from "lucide-react";
import { api, download } from "../lib/api";
import { Code, Panel, useAction, useAsync } from "../lib/ui";
import { DatabaseSettings } from "./DatabaseSettings";
import { PaginationSettingsPanel } from "./PaginationSettings";
import { EmailSettings } from "./EmailSettings";
import { SecuritySettings } from "./SecuritySettings";
import { AppearanceSettings } from "./AppearanceSettings";
import { BackupSettings } from "./BackupSettings";

export function SettingsPage() {
  const { data, reload } = useAsync(() => api.get("/system/settings"), []);
  const [s, setS] = useState<any>(null);
  const act = useAction();
  useEffect(() => data && setS(structuredClone(data.settings)), [data]);
  if (!s) return <div className="text-foreground-muted">Loading…</div>;
  const save = async (key: string) => (await act(() => api.put(`/system/settings/${key}`, s[key]), "Settings saved")) && reload();
  const patch = (key: string, value: any) => setS((x: any) => ({ ...x, [key]: { ...x[key], ...value } }));

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Settings" />
      <Tabs defaultValue="auth" variant="enclosed">
        <TabsList>
          <TabsTrigger value="auth">Authentication</TabsTrigger>
          <TabsTrigger value="rate">Rate limiting</TabsTrigger>
          <TabsTrigger value="pagination">Pagination</TabsTrigger>
          <TabsTrigger value="database">Database</TabsTrigger>
          <TabsTrigger value="storage">Storage</TabsTrigger>
          <TabsTrigger value="backups">Backups</TabsTrigger>
          <TabsTrigger value="email">Email</TabsTrigger>
          <TabsTrigger value="security">Security</TabsTrigger>
          <TabsTrigger value="appearance">Appearance</TabsTrigger>
          <TabsTrigger value="sdk">SDK & types</TabsTrigger>
        </TabsList>

        <TabsContent value="auth">
          <div className="flex flex-col gap-6 pt-5">
            <Panel title="Application users" subtitle="JWT HS256 (15 min) + refresh tokens with rotation and reuse detection" actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={() => save("auth")}>Save</Button>}>
              <div className="grid items-start gap-4 md:grid-cols-2">
                <Switch checked={!!s.auth.allowRegistration} onChange={(v) => patch("auth", { allowRegistration: v })} label="Public registration" description="POST /auth/register" />
                <Input label="Default role" value={s.auth.defaultRole ?? "authenticated"} onChange={(v) => patch("auth", { defaultRole: v })} />
              </div>
            </Panel>
            <OAuthProviders s={s} setS={setS} presets={data.oauthPresets} onSave={() => save("auth")} />
          </div>
        </TabsContent>

        <TabsContent value="rate">
          <div className="pt-5">
            <RateLimits s={s} setS={setS} onSave={() => save("rateLimit")} />
          </div>
        </TabsContent>

        <TabsContent value="pagination">
          <div className="pt-5">
            <PaginationSettingsPanel />
          </div>
        </TabsContent>

        <TabsContent value="database">
          <div className="pt-5">
            <DatabaseSettings />
          </div>
        </TabsContent>

        <TabsContent value="backups">
          <div className="pt-5">
            <BackupSettings />
          </div>
        </TabsContent>

        <TabsContent value="email">
          <div className="pt-5">
            <EmailSettings />
          </div>
        </TabsContent>

        <TabsContent value="security">
          <div className="pt-5">
            <SecuritySettings />
          </div>
        </TabsContent>

        <TabsContent value="appearance">
          <div className="pt-5">
            <AppearanceSettings />
          </div>
        </TabsContent>

        <TabsContent value="storage">
          <div className="pt-5">
            <Panel title="Storage adapter" subtitle="Existing files stay on the driver they were uploaded with" actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={() => save("storage")}>Save</Button>}>
              <div className="flex flex-col gap-4">
                <div className="w-full sm:w-72">
                  <Select label="Driver" value={s.storage.driver} onChange={(v) => patch("storage", { driver: v })} options={[{ value: "local", label: "Local filesystem (data/media)" }, { value: "s3", label: "Amazon S3" }, { value: "r2", label: "Cloudflare R2" }]} />
                </div>
                {s.storage.driver !== "local" && (
                  <div className="grid gap-4 md:grid-cols-2">
                    {(["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey"] as const).map((k) => (
                      <Input key={k} label={k} type={k === "secretAccessKey" ? "password" : "text"} value={s.storage.s3?.[k] ?? ""} placeholder={k === "endpoint" ? (s.storage.driver === "r2" ? "https://<account>.r2.cloudflarestorage.com" : "https://s3.eu-west-1.amazonaws.com") : ""} onChange={(v) => patch("storage", { s3: { ...s.storage.s3, [k]: v } })} />
                    ))}
                  </div>
                )}
              </div>
            </Panel>
          </div>
        </TabsContent>

        <TabsContent value="sdk">
          <div className="pt-5">
            <Sdk />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function OAuthProviders({ s, setS, presets, onSave }: { s: any; setS: (f: any) => void; presets: Record<string, any>; onSave: () => void }) {
  const providers: Record<string, any> = s.auth.oauthProviders ?? {};
  const [name, setName] = useState("github");
  const set = (p: string, v: any) => setS((x: any) => ({ ...x, auth: { ...x.auth, oauthProviders: { ...x.auth.oauthProviders, [p]: v } } }));
  return (
    <Panel title="OAuth2 providers" subtitle={<span className="break-all">Callback: {window.location.origin.replace(":5173", ":4000")}/auth/oauth/&lt;provider&gt;/callback</span>} actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={onSave}>Save</Button>}>
      <div className="flex flex-col gap-4">
        {Object.entries(providers).map(([p, cfg]) => (
          <div key={p} className="rounded-control border border-border p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="flex items-center gap-2 font-medium text-foreground">
                {p} {presets[p] && <Badge size="sm">preset</Badge>}
              </span>
              <div className="flex items-center gap-3">
                <Switch size="sm" checked={cfg.enabled !== false} onChange={(v) => set(p, { ...cfg, enabled: v })} aria-label="Enabled" />
                <Button size="icon" variant="ghost" aria-label="Remove" icon={<Trash2 className="h-4 w-4" />} onClick={() => setS((x: any) => { const o = { ...x.auth.oauthProviders }; delete o[p]; return { ...x, auth: { ...x.auth, oauthProviders: o } }; })} />
              </div>
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <Input size="sm" label="Client ID" value={cfg.clientId ?? ""} onChange={(v) => set(p, { ...cfg, clientId: v })} />
              <Input size="sm" label="Client secret" type="password" value={cfg.clientSecret ?? ""} onChange={(v) => set(p, { ...cfg, clientSecret: v })} />
              {!presets[p] && (["authorizeUrl", "tokenUrl", "userInfoUrl", "scope"] as const).map((k) => <Input key={k} size="sm" label={k} value={cfg[k] ?? ""} onChange={(v) => set(p, { ...cfg, [k]: v })} />)}
              <Input size="sm" label="Redirect after login" value={cfg.redirectUrl ?? ""} placeholder="https://app.example.com/auth/callback" onChange={(v) => set(p, { ...cfg, redirectUrl: v })} />
            </div>
          </div>
        ))}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1 sm:w-56 sm:flex-none">
              <Input size="sm" label="Add provider" value={name} onChange={(v) => setName(v.replace(/[^a-z0-9_-]/gi, "").toLowerCase())} />
            </div>
            <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} disabled={!name || !!providers[name]} onClick={() => set(name, { clientId: "", clientSecret: "", enabled: true })}>
              Add
            </Button>
          </div>
          <span className="text-xs text-foreground-muted">github, google or a custom name</span>
        </div>
      </div>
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
      <div className="flex flex-col gap-5">
        <Switch checked={!!r.enabled} onChange={(v) => set({ enabled: v })} label="Enabled" />
        <div className="grid gap-4 md:grid-cols-2">
          <Input label="Default: requests" type="number" value={String(r.default?.max ?? 300)} onChange={(v) => set({ default: { ...r.default, max: Number(v) } })} />
          <Input label="Default: window (ms)" type="number" value={String(r.default?.windowMs ?? 60000)} onChange={(v) => set({ default: { ...r.default, windowMs: Number(v) } })} />
        </div>
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium text-foreground">Per endpoint</span>
          {Object.entries(endpoints).map(([k, v]: any) => (
            <div key={k} className="grid grid-cols-[minmax(0,1fr)_120px_140px_auto] items-end gap-2">
              <code className="truncate pb-2 text-sm text-foreground">{k}</code>
              <Input size="sm" label="max" type="number" value={String(v.max)} onChange={(x) => set({ endpoints: { ...endpoints, [k]: { ...v, max: Number(x) } } })} />
              <Input size="sm" label="ms" type="number" value={String(v.windowMs)} onChange={(x) => set({ endpoints: { ...endpoints, [k]: { ...v, windowMs: Number(x) } } })} />
              <Button size="icon" variant="ghost" aria-label="Remove" className="h-(--ui-control-sm) w-(--ui-control-sm)" icon={<Trash2 className="h-4 w-4" />} onClick={() => { const o = { ...endpoints }; delete o[k]; set({ endpoints: o }); }} />
            </div>
          ))}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1 sm:w-80 sm:flex-none">
                <Input size="sm" aria-label="Endpoint" value={ep} onChange={setEp} />
              </div>
              <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => set({ endpoints: { ...endpoints, [ep]: { max: 60, windowMs: 60000 } } })}>
                Add
              </Button>
            </div>
            <span className="text-xs text-foreground-muted">METHOD /path (numeric ids become :id)</span>
          </div>
        </div>
      </div>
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
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download("/system/sdk/types.ts", "stingray.types.ts"))}>
            Types only
          </Button>
          <Button size="sm" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download("/system/sdk/client.ts", "stingray.client.ts"))}>
            Full client
          </Button>
        </div>
      }
    >
      <Code className="max-h-[520px] text-xs">{`// Usage\nimport { StingrayClient } from "./stingray.client";\nconst sr = new StingrayClient({ baseUrl: "http://localhost:4000", apiKey: "sr_…" });\nconst { data } = await sr.query("posts", { where: { status: { _eq: "published" } }, include: { author: true } });\n\n${types ?? ""}`}</Code>
    </Panel>
  );
}
