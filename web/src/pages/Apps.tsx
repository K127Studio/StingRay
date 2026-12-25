import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { FormNote, TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Card, Checkbox, Code, Fieldset, Header, Heading, Image, Input, Link, List, ListItem, Paragraph, Select, Strong, Switch, Text, Textarea } from "@dem-ui/core/base";
import { DeleteButton, Modal, ModalBody, ModalFooter, ModalHeader, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { ExternalLink, ArrowLeft, Blocks, Check, Download, Link2, Pencil, Play, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { useSchema } from "../App";
import { api, apiUrl, type ModelDef } from "../lib/api";
import { CodeArea, ConditionsField, Empty, fmtDate, Loading, Panel, preview, StatusBadge, useAction, useAsync, useToast } from "../lib/ui";
import { SecretField, type SecretInput, type SecretState } from "./EmailSettings";

interface AppInput {
  key: string;
  label: string;
  type: "text" | "textarea" | "number" | "boolean" | "select" | "multiselect" | "url" | "email" | "color" | "json" | "model" | "secret" | "field" | "fields" | "locales";
  help?: string;
  placeholder?: string;
  variables?: string[];
  group?: string;
  showIf?: Record<string, unknown>;
  required?: boolean;
  default?: unknown;
  options?: { value: string; label: string }[];
  fieldTypes?: string[];
  relations?: boolean;
  of?: string;
  translatable?: boolean;
  events?: string[];
}
interface Permissions {
  network: string[];
  records: "none" | "read" | "write";
  email: boolean;
  media: boolean;
  ai: boolean;
  request: boolean;
}
interface Manifest {
  id: string;
  name: string;
  version: string;
  summary: string;
  description: string;
  author: string;
  homepage?: string;
  category: string;
  icon?: string;
  screenshots: string[];
  background: string[];
  links: { label: string; url: string }[];
  pricing: { type: "free" | "paid" | "freemium"; label?: string; url?: string };
  connect?: { label: string; help?: string; saves: string[]; manual: boolean };
  permissions: Permissions;
  settings: AppInput[];
  events: string[];
  defaultEvents: string[];
  options: AppInput[];
}
interface Connection {
  id?: number;
  model: string;
  events: string[];
  options: Record<string, any>;
  conditions: Record<string, unknown> | null;
  on_error: "continue" | "block";
  enabled: boolean;
  problem?: string | null;
}
interface Installed {
  version: string;
  enabled: boolean;
  installed_at: string;
  values: Record<string, any>;
  secrets: Record<string, SecretState>;
  missing: string[];
  connected: boolean;
  filesMissing: boolean;
  update: Manifest | null;
  newPermissions: string[];
  connections: Connection[];
}
interface AppInfo {
  manifest: Manifest;
  source: string;
  registry: { name: string; official: boolean; host: string } | null;
  installed: Installed | null;
}
interface AppDetails extends AppInfo {
  models: { name: string; problem: string | null }[];
}
interface Run {
  id: number;
  connection_id: number;
  model: string;
  record_id: string | null;
  event: string;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  log: string[];
  error: string | null;
  duration_ms: number | null;
  created_at: string;
  retryable: boolean;
}

const EVENT_LABELS: Record<string, string> = {
  beforeCreate: "Before create",
  beforeUpdate: "Before update",
  beforeDelete: "Before delete",
  afterCreate: "After create",
  afterUpdate: "After update",
  afterDelete: "After delete",
  afterPublish: "After publish",
  afterUnpublish: "After unpublish",
  manual: "Run by hand",
};
const PRICE = { free: "Free", paid: "Paid", freemium: "Free plan" };
const price = (m: Manifest) => m.pricing.label ?? PRICE[m.pricing.type];

/** The app's own colours, with black or white text, whichever reads better on them. */
function brand(m: Manifest): CSSProperties | undefined {
  const [a, b = a] = m.background;
  if (!a) return undefined;
  const light = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => (parseInt(hex.slice(i, i + 2), 16) / 255) ** 2.2);
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  return { background: `linear-gradient(120deg, ${a}, ${b})`, color: (light(a) + light(b)) / 2 > 0.18 ? "#0a0a0a" : "#ffffff" };
}

/** Whether an input is asked, given the other values of its form and the events picked. */
function isAsked(f: AppInput, all: AppInput[], values: Record<string, any>, events?: string[]) {
  if (f.events && events && !f.events.some((e) => events.includes(e))) return false;
  return Object.entries(f.showIf ?? {}).every(([k, wanted]) => {
    const v = values[k] ?? all.find((x) => x.key === k)?.default ?? null;
    return Array.isArray(wanted) ? wanted.includes(v) : v === wanted;
  });
}

const asset = (id: string, path: string) => apiUrl(`/app-assets/${id}/${path}`);

function permissionLines(p: Permissions) {
  return [
    ...(p.network.includes("*") ? ["Send data to any website"] : p.network.map((h) => (h.startsWith("{") ? "Send data to the address you enter in its settings" : `Send data to ${h}`))),
    ...(p.records === "write" ? ["Read and change records of every model"] : p.records === "read" ? ["Read records of every model"] : []),
    ...(p.email ? ["Send email with your email settings"] : []),
    ...(p.media ? ["Add files to the media library"] : []),
    ...(p.ai ? ["Write and translate with the AI of Settings → AI: the texts go to the provider chosen there"] : []),
    ...(p.request ? ["See who changes records: IP address, device and account"] : []),
  ];
}

function AppIcon({ app, className = "h-12 w-12" }: { app: Manifest; className?: string }) {
  if (!app.icon)
    return (
      <Text className={`grid shrink-0 place-items-center rounded-control border border-border ${className}`}>
        <Blocks className="h-1/2 w-1/2 text-foreground-muted" strokeWidth={1.25} />
      </Text>
    );
  return <Image src={asset(app.id, app.icon)} alt="" roundness="control" className={`shrink-0 ${className}`} />;
}

function AppStatus({ app }: { app: AppInfo }) {
  const i = app.installed;
  if (!i) return null;
  return (
    <Text className="flex flex-wrap gap-1.5">
      {i.filesMissing ? <Badge variant="danger">files missing</Badge> : !i.enabled ? <Badge>off</Badge> : i.missing.length ? <Badge variant="warning">needs setup</Badge> : <Badge variant="success">installed</Badge>}
      {i.update && !i.filesMissing && (
        <Badge variant="primary">
          update {i.update.version}
        </Badge>
      )}
    </Text>
  );
}

/* ----------------------------------------------------------------- list */

const REMOVE_QUESTION = "Its settings, connections and run history are deleted. What it wrote in your records stays.";

export function AppsPage() {
  const { data, error, reload } = useAsync(() => api.get<{ apps: AppInfo[]; missing: { id: string; version: string }[]; problems: { dir: string; error: string }[] }>("/system/apps"), []);
  const act = useAction();
  const toast = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    await act(() => api.get("/system/apps?refresh=1"));
    await reload();
    setRefreshing(false);
  };
  const heading = (
    <TabHeading title="Apps" subtitle="Ready-made features you connect to your models: translation, images, notifications and more">
      <Button size="sm" variant="secondary" icon={<RefreshCw className="h-4 w-4" />} isLoading={refreshing} onClick={refresh}>
        Check for updates
      </Button>
    </TabHeading>
  );
  if (!data) return <Box className="flex flex-col gap-6">{heading}{error ? <Text className="text-danger">{error}</Text> : <Loading />}</Box>;
  const installed = data.apps.filter((a) => a.installed);
  const available = data.apps.filter((a) => !a.installed);
  return (
    <Box className="flex flex-col gap-6">
      {heading}
      <Tabs defaultValue={installed.length || data.missing.length ? "installed" : "available"} variant="enclosed">
        <TabsList>
          <TabsTrigger value="installed">Installed ({installed.length + data.missing.length})</TabsTrigger>
          <TabsTrigger value="available">Available ({available.length})</TabsTrigger>
        </TabsList>
        <TabsContent value="installed">
          <Box className="flex flex-col gap-4">
            {data.missing.map((m) => (
              <FormNote key={m.id} tone="danger" className="flex flex-wrap items-center justify-between gap-3 rounded-card bg-transparent px-4 py-3">
                <Text className="text-foreground">
                  <Strong>{m.id}</Strong> {m.version} is installed, but its files are gone. Put them back, or remove the app.
                </Text>
                <DeleteButton
                  title={`Remove "${m.id}"?`}
                  question={REMOVE_QUESTION}
                  confirmLabel="Remove"
                  buttonProps={{ size: "xs", variant: "secondary", icon: undefined }}
                  onDelete={() => api.del(`/system/apps/${m.id}`)}
                  onDeleted={() => (toast("ok", "App removed"), reload())}
                >
                  Remove
                </DeleteButton>
              </FormNote>
            ))}
            {installed.length ? <Grid apps={installed} /> : !data.missing.length && <Empty icon={Blocks} title="No apps installed">Pick one from the Available tab.</Empty>}
          </Box>
        </TabsContent>
        <TabsContent value="available">
          <Box className="flex flex-col gap-4">
            {available.length ? (
              <Grid apps={available} />
            ) : (
              <Empty icon={Blocks} title="Nothing else to install">
                New apps show up here when the catalog has them. You can also put your own in <Code>extensions/apps</Code>.
              </Empty>
            )}
            {data.problems.map((p) => (
              <FormNote key={p.dir} tone="danger" className="border-border bg-transparent text-xs break-words">
                {p.dir}: {p.error}
              </FormNote>
            ))}
          </Box>
        </TabsContent>
      </Tabs>
    </Box>
  );
}

function Grid({ apps }: { apps: AppInfo[] }) {
  return (
    <Box className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {apps.map((a) => (
        <Button key={a.manifest.id} variant="tile" href={`/apps/${a.manifest.id}`} className="overflow-hidden bg-white/[0.02] p-0 hover:border-accent/60">
          <Text className="flex w-full flex-1 flex-col gap-3 p-4">
            <Text className="flex w-full items-start gap-3">
              <AppIcon app={a.manifest} />
              <Text className="min-w-0 flex-1">
                <Text size="md" isTruncated weight="medium" className="block text-foreground">{a.manifest.name}</Text>
                <Text isTruncated size="xs" isMuted className="block">
                  {a.manifest.category} · {a.manifest.author}
                </Text>
              </Text>
              {a.installed ? <AppStatus app={a} /> : <Badge>{price(a.manifest)}</Badge>}
            </Text>
            <Text size="sm" isMuted>{a.manifest.summary}</Text>
          </Text>
        </Button>
      ))}
    </Box>
  );
}

/* ----------------------------------------------------------------- one app */

export function AppPage({ id }: { id: string }) {
  const { data, error, reload } = useAsync(() => api.get<AppDetails>(`/system/apps/${id}`), [id]);
  const [asking, setAsking] = useState<"install" | "update" | null>(null);
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const toast = useToast();
  // Back from the vendor's site: the outcome waits on the server, the address only has its key.
  useEffect(() => {
    const key = new URLSearchParams(window.location.search).get("connect");
    if (!key) return;
    history.replaceState(null, "", window.location.pathname);
    api.get<{ ok: boolean; message: string }>(`/system/apps/${id}/connect/${encodeURIComponent(key)}`).then((r) => toast(r.ok ? "ok" : "error", r.message), () => {});
  }, []);
  const back = (
    <Button size="sm" variant="ghost" icon={<ArrowLeft className="h-4 w-4" />} href="/apps">
      Apps
    </Button>
  );
  if (!data)
    return (
      <Box className="flex flex-col items-start gap-4">
        {back}
        {error ? <Text className="text-danger">{error}</Text> : <Loading />}
      </Box>
    );
  const { manifest: m, installed } = data;
  // What an install or an update brings: may be newer than what is running.
  const next = installed?.update ?? m;

  const confirm = async (what: "install" | "update") => {
    setBusy(true);
    const ok = await act(() => api.post(`/system/apps/${id}/${what}`, { version: next.version }), what === "install" ? `${m.name} installed` : `${m.name} updated`);
    setBusy(false);
    setAsking(null);
    if (ok || what === "update") reload();
  };

  return (
    <Box className="flex flex-col gap-6">
      <Box>{back}</Box>
      <Header className={`flex flex-wrap items-start gap-4 ${m.background.length ? "rounded-card p-5" : ""}`} style={brand(m)}>
        <AppIcon app={m} className="h-16 w-16" />
        <Box className="min-w-0 flex-1 basis-64">
          <Box className="flex flex-wrap items-center gap-2">
            <Heading level={1} size="2xl" className={m.background.length ? "text-inherit" : undefined}>{m.name}</Heading>
          </Box>
          <Paragraph size="sm" isMuted={!m.background.length} className="mt-1">
            {m.author} · {m.category} · version {installed?.version ?? m.version}
          </Paragraph>
        </Box>
      </Header>
      <Box className="flex flex-wrap items-center justify-between gap-3">
        <Box className="flex flex-wrap items-center gap-2">
          <AppStatus app={data} />
          <Badge>{price(m)}</Badge>
          <ExternalButton href={m.pricing.url}>{m.pricing.type === "free" ? "Pricing" : "Get a licence"}</ExternalButton>
          {m.links.map((l) => (
            <ExternalButton key={l.url} href={l.url}>
              {l.label}
            </ExternalButton>
          ))}
        </Box>
        <Box className="flex flex-wrap items-center gap-4">
          {installed ? (
            <>
              <Switch
                checked={installed.enabled}
                label="On"
                onChange={async (v) => {
                  await act(() => api.put(`/system/apps/${id}/enabled`, { enabled: v }), v ? `${m.name} is on` : `${m.name} is off`);
                  reload();
                }}
              />
              {installed.update && (
                <Button size="sm" icon={<RefreshCw className="h-4 w-4" />} onClick={() => setAsking("update")}>
                  {installed.filesMissing ? "Download again" : `Update to ${installed.update.version}`}
                </Button>
              )}
              <DeleteButton
                title={`Remove ${m.name}?`}
                question={REMOVE_QUESTION}
                confirmLabel="Remove"
                buttonProps={{ size: "sm", variant: "secondary" }}
                onDelete={() => api.del(`/system/apps/${id}`)}
                onDeleted={() => (toast("ok", `${m.name} removed`), reload())}
              >
                Remove
              </DeleteButton>
            </>
          ) : (
            <Button size="sm" icon={<Download className="h-4 w-4" />} onClick={() => setAsking("install")}>
              Install
            </Button>
          )}
        </Box>
      </Box>

      {installed && !installed.filesMissing ? (
        <Tabs defaultValue={installed.missing.length ? "settings" : "connections"} variant="enclosed">
          <TabsList>
            <TabsTrigger value="connections">Models</TabsTrigger>
            {m.settings.length > 0 && <TabsTrigger value="settings">Settings</TabsTrigger>}
            <TabsTrigger value="runs">Runs</TabsTrigger>
            <TabsTrigger value="about">About</TabsTrigger>
          </TabsList>
          <TabsContent value="connections">
            <Connections app={data} installed={installed} reload={reload} />
          </TabsContent>
          {m.settings.length > 0 && (
            <TabsContent value="settings">
              <AppSettings app={data} installed={installed} reload={reload} />
            </TabsContent>
          )}
          <TabsContent value="runs">
            <Runs id={id} />
          </TabsContent>
          <TabsContent value="about">
            <About m={m} />
          </TabsContent>
        </Tabs>
      ) : (
        <About m={m} />
      )}

      {(asking === "install" || asking === "update") && (
        <Modal isOpen onClose={() => setAsking(null)} size="lg">
          <ModalHeader>
            {asking === "install" ? "Install" : "Update"} {m.name} {next.version}?
          </ModalHeader>
          <ModalBody>
            <Box className="flex flex-col gap-3 text-sm text-foreground-muted">
              <PermissionList m={next} added={asking === "update" ? installed?.newPermissions : undefined} />
              {!data.registry?.official && <Paragraph size="sm" className="text-warning">Made by {m.author}, not by the Stingray team.{data.registry && ` Its files come from ${data.registry.host}.`}</Paragraph>}
              <Paragraph size="sm">An app is code that runs on your server with the same access as Stingray itself. Install only apps you trust.</Paragraph>
            </Box>
          </ModalBody>
          <ModalFooter>
            <Button variant="secondary" onClick={() => setAsking(null)}>
              Cancel
            </Button>
            <Button isLoading={busy} onClick={() => confirm(asking)}>
              {asking === "install" ? "Install" : "Update"}
            </Button>
          </ModalFooter>
        </Modal>
      )}
    </Box>
  );
}

function ExternalButton({ href, children }: { href?: string; children: ReactNode }) {
  if (!href) return null;
  return (
    <Button variant="chip" size="chip" href={href} isExternalLink className="px-2.5 py-1 text-sm text-foreground hover:border-accent/60" iconPosition="right" icon={<ExternalLink className="h-3.5 w-3.5 text-foreground-muted" />}>
      {children}
    </Button>
  );
}

function PermissionList({ m, added }: { m: Manifest; added?: string[] }) {
  const lines = permissionLines(m.permissions);
  return (
    <Box>
      <Heading level={3} size="sm" className="[font-weight:500] tracking-normal text-foreground">This app can</Heading>
      <List marker="disc" className="mt-1.5">{lines.length ? lines.map((l) => <ListItem key={l}>{l}</ListItem>) : <ListItem>Change only the data of the event it is connected to</ListItem>}</List>
      {!!added?.length && <Paragraph size="sm" className="mt-2 text-warning">New in this version: {added.join(", ")}</Paragraph>}
    </Box>
  );
}

function About({ m }: { m: Manifest }) {
  return (
    <Box className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <Box className="flex flex-col gap-5">
        {m.screenshots.map((s) => (
          <Image key={s} src={asset(m.id, s)} alt={`${m.name} preview`} roundness="card" className="w-full border border-border" />
        ))}
        <Paragraph size="sm" className="max-w-prose leading-relaxed whitespace-pre-line text-foreground">{m.description}</Paragraph>
      </Box>
      <Box className="flex flex-col gap-5 text-sm text-foreground-muted">
        <PermissionList m={m} />
        <Box>
          <Heading level={3} size="sm" className="[font-weight:500] tracking-normal text-foreground">Works on</Heading>
          <Paragraph size="sm" className="mt-1.5">{m.events.map((e) => EVENT_LABELS[e]).join(", ")}</Paragraph>
        </Box>
        {m.homepage && (
          <Link href={m.homepage} isExternal underline="hover">
            {m.homepage.replace(/^https?:\/\//, "")}
          </Link>
        )}
      </Box>
    </Box>
  );
}

/* ----------------------------------------------------------------- settings */

/** The inputs of a form that are asked now, with the headings of their groups. */
function Inputs({ inputs, values, events, render }: { inputs: AppInput[]; values: Record<string, any>; events?: string[]; render: (f: AppInput) => ReactNode }) {
  const asked = inputs.filter((f) => isAsked(f, inputs, values, events));
  return asked.map((f, i) => (
    <Box key={f.key} className="flex flex-col gap-3">
      {f.group && f.group !== asked[i - 1]?.group && <Heading level={3} size="sm" className={i ? "border-t border-border pt-5" : undefined}>{f.group}</Heading>}
      {render(f)}
    </Box>
  ));
}

/** Text with {{variables}}: a click puts one where the cursor is. */
function TemplateInput({ f, value, onChange, names }: { f: AppInput; value: string; onChange: (v: string) => void; names: string[] }) {
  const box = useRef<HTMLDivElement>(null);
  const insert = (name: string) => {
    const input = box.current?.querySelector<HTMLTextAreaElement>("textarea, input");
    const [from, to] = [input?.selectionStart ?? value.length, input?.selectionEnd ?? value.length];
    const text = `{{${name}}}`;
    onChange(value.slice(0, from) + text + value.slice(to));
    requestAnimationFrame(() => {
      input?.focus();
      input?.setSelectionRange(from + text.length, from + text.length);
    });
  };
  const common = { label: f.label, value, onChange, description: f.help, placeholder: f.placeholder };
  return (
    <Box ref={box} className="flex flex-col gap-2">
      {f.type === "textarea" ? <Textarea rows={3} {...common} /> : <Input {...common} />}
      <Box className="flex flex-wrap gap-1.5">
        {names.map((n) => (
          <Button key={n} variant="chip" size="chip" className="px-1.5 font-mono hover:border-accent/60" onClick={() => insert(n)}>
            {`{{${n}}}`}
          </Button>
        ))}
      </Box>
    </Box>
  );
}

/** One plain input (not a secret) of the settings or of a connection. */
function InputField({ f, value, onChange, model }: { f: AppInput; value: any; onChange: (v: any) => void; model?: ModelDef }) {
  const { models } = useSchema();
  // Apps never receive passwords.
  const fields = (model?.fields ?? []).filter((x) => x.type !== "password");
  if (f.type === "boolean")
    return (
      <Switch checked={value === true} onChange={onChange} label={f.label} description={f.help} />
    );
  if (f.type === "select" || f.type === "model")
    return (
      <Box>
        <Select label={f.label} value={value ?? ""} onChange={onChange} options={f.type === "model" ? models.map((m) => ({ value: m.name, label: m.name })) : f.options!} placeholder={f.placeholder ?? "Choose…"} />
        {f.help && <Paragraph size="xs" isMuted className="mt-1">{f.help}</Paragraph>}
      </Box>
    );
  if (f.type === "color")
    return (
      <Box className="flex items-center gap-3">
        <Box className="w-12">
          <Input type="color" aria-label={f.label} value={value || "#000000"} onChange={onChange} className="p-1" />
        </Box>
        <Text size="sm" weight="medium">{f.label}</Text>
      </Box>
    );
  if (f.type === "field" || f.type === "fields" || f.type === "locales" || f.type === "multiselect") {
    const names = Object.fromEntries((f.options ?? []).map((o) => [o.value, o.label]));
    const choices =
      f.type === "multiselect" ? Object.keys(names) : f.type === "locales"
        ? (model?.i18n.locales ?? []).filter((l) => l !== model?.i18n.defaultLocale)
        : [
            ...fields.filter((x) => (!f.fieldTypes || f.fieldTypes.includes(x.type)) && (!f.translatable || x.translatable || x.perLanguage)).map((x) => x.name),
            ...(f.relations ? (model?.relations ?? []).flatMap((r) => (r.type === "belongsTo" && r.foreignKey ? [r.foreignKey] : [])) : []),
          ];
    if (f.type === "field")
      return (
        <Box>
        <Select label={f.label} value={value ?? ""} onChange={onChange} options={[...(f.required ? [] : [{ value: "", label: "None" }]), ...choices.map((c) => ({ value: c, label: c }))]} placeholder="Choose…" />
        {f.help && <Paragraph size="xs" isMuted className="mt-1">{f.help}</Paragraph>}
      </Box>
      );
    const picked: string[] = value ?? [];
    return (
      <Fieldset legend={f.label}>
        <Box className="flex flex-wrap gap-x-5 gap-y-2">
          {choices.length ? choices.map((c) => <Checkbox key={c} label={names[c] ?? c} checked={picked.includes(c)} onChange={(v) => onChange(v ? [...picked, c] : picked.filter((x) => x !== c))} />) : <Text size="sm" isMuted>Nothing to pick</Text>}
        </Box>
        {f.help && <Paragraph size="xs" isMuted className="mt-2">{f.help}</Paragraph>}
      </Fieldset>
    );
  }
  const text = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value, null, 2) : String(value);
  const common = { label: f.label, value: text, onChange, description: f.help, placeholder: f.placeholder };
  if (f.variables) return <TemplateInput f={f} value={text} onChange={onChange} names={[...f.variables, ...fields.map((x) => x.name).filter((n) => !f.variables!.includes(n))]} />;
  if (f.type === "json") return <CodeArea rows={6} {...common} />;
  if (f.type === "textarea") return <Textarea rows={3} {...common} />;
  return <Input type={f.type === "number" || f.type === "url" || f.type === "email" ? f.type : "text"} {...common} />;
}

function AppSettings({ app, installed, reload }: { app: AppInfo; installed: Installed; reload: () => void }) {
  const [values, setValues] = useState(installed.values);
  const [secrets, setSecrets] = useState<Record<string, SecretInput>>({});
  const [busy, setBusy] = useState<"save" | "test" | "connect" | null>(null);
  const act = useAction();
  const url = `/system/apps/${app.manifest.id}`;
  const dirty = JSON.stringify(values) !== JSON.stringify(installed.values) || Object.values(secrets).some((s) => s.action !== "keep");
  const connect = app.manifest.connect;
  // What the connection fills in is not typed by hand, unless the app allows it.
  const asked = app.manifest.settings.filter((f) => !connect || connect.manual || !connect.saves.includes(f.key));
  const goConnect = async () => {
    setBusy("connect");
    const r = await act(() => api.post<{ url: string }>(`${url}/connect`, {}));
    if (r) window.location.assign(r.url);
    else setBusy(null);
  };
  const save = async () => {
    setBusy("save");
    const ok = await act(() => api.put(`${url}/settings`, { values, secrets }), "Settings saved");
    setBusy(null);
    if (ok) {
      setSecrets({});
      reload();
    }
  };
  const test = async () => {
    setBusy("test");
    const r = await act(() => api.post<{ message: string }>(`${url}/test`, {}));
    setBusy(null);
    if (r) act(async () => r, r.message);
  };
  return (
    <Panel title="Settings" subtitle="Used by every model this app is connected to. Secrets are stored encrypted and never shown again.">
      <Box className="flex max-w-xl flex-col gap-5">
        {installed.missing.length > 0 && <Paragraph size="sm" className="text-warning">Still needed before the app can run: {installed.missing.join(", ")}</Paragraph>}
        {connect && (
          <Card variant="inset" className="flex flex-col items-start gap-2 bg-transparent p-4">
            {connect.help && <Paragraph size="sm" isMuted>{connect.help}</Paragraph>}
            <Box className="flex flex-wrap items-center gap-3">
              <Button variant={installed.connected ? "secondary" : "primary"} icon={<Link2 className="h-4 w-4" />} isLoading={busy === "connect"} disabled={dirty} onClick={goConnect}>
                {installed.connected ? "Connect again" : connect.label}
              </Button>
              {installed.connected && (
                <>
                  <Text size="sm" className="flex items-center gap-1 text-success">
                    <Check className="h-4 w-4" /> Connected
                  </Text>
                  <Button variant="text" size="text" className="text-danger hover:text-danger hover:underline" onClick={async () => (await act(() => api.del(`${url}/connect`), "Disconnected")) && reload()}>
                    Disconnect
                  </Button>
                </>
              )}
            </Box>
            {dirty && <Paragraph size="xs" isMuted>Save your changes first</Paragraph>}
          </Card>
        )}
        <Inputs inputs={asked} values={values} render={(f) =>
          f.type === "secret" ? (
            <SecretField key={f.key} label={f.label} description={f.help} state={installed.secrets[f.key]} value={secrets[f.key] ?? { action: "keep" }} onChange={(v) => setSecrets({ ...secrets, [f.key]: v })} />
          ) : (
            <InputField key={f.key} f={f} value={values[f.key]} onChange={(v) => setValues({ ...values, [f.key]: v })} />
          )
        } />
        <Box className="flex gap-2">
          <Button onClick={save} isLoading={busy === "save"} disabled={!dirty}>
            Save
          </Button>
          <Button variant="secondary" onClick={test} isLoading={busy === "test"} disabled={dirty || installed.missing.length > 0}>
            Test
          </Button>
        </Box>
      </Box>
    </Panel>
  );
}

/* ----------------------------------------------------------------- connections */

function Connections({ app, installed, reload }: { app: AppDetails; installed: Installed; reload: () => void }) {
  const [editing, setEditing] = useState<Connection | null>(null);
  const [running, setRunning] = useState<Connection | null>(null);
  const act = useAction();
  const toast = useToast();
  const url = `/system/apps/${app.manifest.id}/connections`;
  const blank = (): Connection => ({
    model: app.models.find((m) => !m.problem)?.name ?? "",
    events: app.manifest.defaultEvents,
    options: Object.fromEntries(app.manifest.options.map((f) => [f.key, f.default ?? (f.type === "fields" || f.type === "locales" ? [] : null)])),
    conditions: null,
    on_error: "continue",
    enabled: true,
  });
  return (
    <Panel
      title="Connected models"
      subtitle="The app runs only on the models you connect it to"
      actions={
        <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing(blank())}>
          Connect a model
        </Button>
      }
    >
      {installed.connections.length === 0 ? (
        <Paragraph size="sm" isMuted>Not connected to any model yet, so it never runs.</Paragraph>
      ) : (
        <List className="flex flex-col divide-y divide-border">
          {installed.connections.map((c) => (
            <ListItem key={c.id} className="flex flex-wrap items-center gap-3 py-3 first:pt-0 last:pb-0">
              <Box className="min-w-0 flex-1 basis-60">
                <Text as="div" weight="medium" className="text-foreground">{c.model}</Text>
                <Paragraph size="xs" isMuted>{c.events.map((e) => EVENT_LABELS[e]).join(", ") || "Only when asked"}{c.conditions ? " · with conditions" : ""}</Paragraph>
                {c.problem && <Paragraph size="xs" className="text-danger">{c.problem}</Paragraph>}
              </Box>
              <Switch size="sm" aria-label={`${c.model} on`} checked={c.enabled} onChange={async (v) => (await act(() => api.put(`${url}/${c.id}`, { ...c, enabled: v })), reload())} />
              <Box className="flex gap-1">
                <Button size="xs" variant="ghost" icon={<Play className="h-3.5 w-3.5" />} onClick={() => setRunning(c)}>
                  Run
                </Button>
                <Button size="xs" variant="ghost" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditing(structuredClone(c))}>
                  Edit
                </Button>
                <DeleteButton
                  title={`Disconnect ${c.model}?`}
                  question="The app stops running on this model and the history of those runs is deleted."
                  confirmLabel="Disconnect"
                  buttonProps={{ size: "xs", "aria-label": `Disconnect ${c.model}`, icon: <Trash2 className="h-3.5 w-3.5" /> }}
                  onDelete={() => api.del(`${url}/${c.id}`)}
                  onDeleted={() => (toast("ok", "Model disconnected"), reload())}
                />
              </Box>
            </ListItem>
          ))}
        </List>
      )}
      {editing && (
        <ConnectionEditor
          app={app}
          initial={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      {running && <RunModal url={`${url}/${running.id}/run`} connection={running} onClose={() => setRunning(null)} />}
    </Panel>
  );
}

function ConnectionEditor({ app, initial, onClose, onSaved }: { app: AppDetails; initial: Connection; onClose: () => void; onSaved: () => void }) {
  const { models } = useSchema();
  const [c, setC] = useState(initial);
  const [bad, setBad] = useState(false);
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const model = models.find((m) => m.name === c.model);
  const problem = app.models.find((m) => m.name === c.model)?.problem;
  const url = `/system/apps/${app.manifest.id}/connections`;
  const save = async () => {
    setBusy(true);
    const ok = await act(() => (c.id ? api.put(`${url}/${c.id}`, c) : api.post(url, c)), c.id ? "Connection saved" : `Connected to ${c.model}`);
    setBusy(false);
    if (ok) onSaved();
  };
  // Fields and languages belong to one model: start over when it changes.
  const pickModel = (name: string) =>
    setC({ ...c, model: name, options: { ...c.options, ...Object.fromEntries(app.manifest.options.filter((f) => !f.of && ["field", "fields", "locales"].includes(f.type)).map((f) => [f.key, f.type === "field" ? null : []])) } });
  // Same for the options that pick from the model chosen in another option.
  const setOption = (f: AppInput, v: unknown) =>
    setC({ ...c, options: { ...c.options, ...Object.fromEntries(app.manifest.options.filter((x) => x.of === f.key).map((x) => [x.key, x.type === "field" ? null : []])), [f.key]: v } });
  return (
    <Modal isOpen onClose={onClose} size="2xl">
      <ModalHeader>{c.id ? `${app.manifest.name} on ${initial.model}` : "Connect a model"}</ModalHeader>
      <ModalBody>
        <Box className="flex flex-col gap-6">
          <Box>
            <Select label="Model" value={c.model} onChange={pickModel} placeholder="Choose…" options={app.models.map((m) => ({ value: m.name, label: m.problem ? `${m.name} (${m.problem.toLowerCase()})` : m.name }))} error={problem ? `${problem}. Change it in Schema first.` : undefined} />
          </Box>
          <Fieldset legend="When">
            <Box className="grid gap-2 sm:grid-cols-2">
              {app.manifest.events
                .filter((e) => model?.drafts || (e !== "afterPublish" && e !== "afterUnpublish"))
                .map((e) => (
                  <Checkbox key={e} label={EVENT_LABELS[e]} checked={c.events.includes(e)} onChange={(v) => setC({ ...c, events: v ? [...c.events, e] : c.events.filter((x) => x !== e) })} />
                ))}
            </Box>
            <Paragraph size="xs" isMuted className="mt-2">"Before" events make the person wait for the app, which can also refuse the operation. "After" events run in the background and are retried when they fail. None picked: it runs only by hand, or when an extension asks for it.</Paragraph>
          </Fieldset>
          {!!c.events.length && <ConditionsField value={c.conditions} onChange={(v, ok) => (setBad(!ok), ok && setC((x) => ({ ...x, conditions: v })))} />}
          {c.events.some((e) => e.startsWith("before")) && (
            <Select
              label="If a “before” event fails"
              value={c.on_error}
              onChange={(v) => setC({ ...c, on_error: v as Connection["on_error"] })}
              options={[
                { value: "continue", label: "Go ahead without the app" },
                { value: "block", label: "Refuse the operation" },
              ]}
            />
          )}
          <Inputs inputs={app.manifest.options} values={c.options} events={c.events} render={(f) => <InputField f={f} model={f.of ? models.find((m) => m.name === c.options[f.of!]) : model} value={c.options[f.key]} onChange={(v) => setOption(f, v)} />} />
        </Box>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={save} isLoading={busy} disabled={!c.model || !!problem || bad}>
          {c.id ? "Save" : "Connect"}
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function RunModal({ url, connection, onClose }: { url: string; connection: Connection; onClose: () => void }) {
  const [recordId, setRecordId] = useState("");
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const run = async () => {
    setBusy(true);
    const ok = await act(() => api.post(url, { recordId: recordId.trim() }), "Started: follow it in Runs");
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Modal isOpen onClose={onClose} size="md">
      <ModalHeader>Run on one record of {connection.model}</ModalHeader>
      <ModalBody>
        <Input label="Record id" value={recordId} onChange={setRecordId} autoFocus />
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={run} isLoading={busy} disabled={!recordId.trim()}>
          Run now
        </Button>
      </ModalFooter>
    </Modal>
  );
}

/* ----------------------------------------------------------------- runs */

function Runs({ id }: { id: string }) {
  const { data, error, reload } = useAsync(() => api.get<Run[]>(`/system/apps/${id}/runs`), [id]);
  const act = useAction();
  const active = data?.some((r) => ["pending", "running", "retrying"].includes(r.status));
  useEffect(() => {
    if (!active) return;
    const t = setInterval(reload, 3000);
    return () => clearInterval(t);
  }, [active, reload]);
  return (
    <Panel
      title="Runs"
      subtitle="The latest 100"
      actions={
        <Button size="sm" variant="secondary" icon={<RefreshCw className="h-4 w-4" />} onClick={reload}>
          Refresh
        </Button>
      }
    >
      {!data ? (
        error ? <Paragraph size="sm" className="text-danger">{error}</Paragraph> : <Loading />
      ) : data.length === 0 ? (
        <Paragraph size="sm" isMuted>No runs yet.</Paragraph>
      ) : (
        <List className="flex flex-col divide-y divide-border">
          {data.map((r) => (
            <ListItem key={r.id} className="py-3 first:pt-0 last:pb-0">
              <Box className="flex flex-wrap items-center gap-2 text-sm">
                <StatusBadge status={r.status} />
                <Text className="text-foreground">
                  {r.model}
                  {r.record_id !== null && ` #${r.record_id}`}
                </Text>
                <Text size="xs" isMuted>
                  {EVENT_LABELS[r.event] ?? r.event} · {fmtDate(r.created_at)}
                  {r.duration_ms !== null && ` · ${r.duration_ms} ms`}
                  {r.attempts > 1 && ` · ${r.attempts} attempts`}
                  {r.status === "retrying" && ` · next try ${fmtDate(r.next_attempt_at)}`}
                </Text>
                {r.retryable && (
                  <Button size="xs" variant="ghost" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.post(`/system/apps/${id}/runs/${r.id}/retry`, {})), reload())}>
                    Retry
                  </Button>
                )}
              </Box>
              {(r.error || r.log.length > 0) && (
                <Box className="mt-1.5 flex flex-col gap-0.5 text-xs break-words">
                  {r.log.map((l, i) => (
                    <Text key={i} isMuted>
                      {l}
                    </Text>
                  ))}
                  {r.error && <Text className="text-danger">{r.error}</Text>}
                </Box>
              )}
            </ListItem>
          ))}
        </List>
      )}
    </Panel>
  );
}
