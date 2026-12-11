import { useEffect, useState } from "react";
import { Badge, Button, Input, Select } from "@dem-ui/core/base";
import { CheckCircle2, Database, Plug, Plus, Save, Trash2, XCircle } from "lucide-react";
import { api } from "../lib/api";
import { CodeArea, Panel, useAction, useAsync } from "../lib/ui";

type Driver = "postgres" | "mysql" | "sqlite";
interface TestResult {
  ok: boolean;
  ms: number;
  server?: string;
  detail?: string;
  error?: string;
}

const DRIVERS = [
  { value: "postgres", label: "PostgreSQL" },
  { value: "mysql", label: "MySQL / MariaDB" },
  { value: "sqlite", label: "SQLite (file)" },
];
const SSL_MODES = [
  { value: "disable", label: "Disabled" },
  { value: "require", label: "Require (no certificate check)" },
  { value: "verify-ca", label: "Verify CA" },
  { value: "verify-full", label: "Verify full (CA + hostname)" },
];
const URL_HINT: Record<Driver, string> = {
  postgres: "postgres://user:password@host:5432/database",
  mysql: "mysql://user:password@host:3306/database",
  sqlite: "",
};

const size = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

export function DatabaseSettings() {
  const { data, reload } = useAsync(() => api.get("/system/database"), []);
  const [s, setS] = useState<any>(null);
  const [password, setPassword] = useState("");
  const [test, setTest] = useState<TestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const act = useAction();

  useEffect(() => {
    if (data) {
      setS(structuredClone(data.settings));
      setPassword("");
    }
  }, [data]);
  if (!data || !s) return <div className="text-foreground-muted">Loading…</div>;

  const set = (patch: any) => (setS((x: any) => ({ ...x, ...patch })), setTest(null));
  const setPool = (patch: any) => set({ pool: { ...s.pool, ...patch } });
  const setSsl = (patch: any) => set({ ssl: { ...s.ssl, ...patch } });
  const payload = () => {
    const { hasPassword, ...rest } = s;
    return password ? { ...rest, password } : rest;
  };
  const isSql = s.driver !== "sqlite";
  const active = data.active;

  const runTest = async () => {
    setTesting(true);
    const r = await act(() => api.post<TestResult>("/system/database/test", payload()));
    setTesting(false);
    if (r) setTest(r);
  };
  const save = async () => {
    if (await act(() => api.put("/system/database", payload()), "Database settings saved")) reload();
  };

  return (
    <div className="flex flex-col gap-6">
      <Panel title="Active database" subtitle="The engine currently runs on this database (STINGRAY_DB in .env)">
        <div className="flex flex-col gap-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-2 flex items-center gap-2 font-medium text-foreground">
              <Database className="h-4 w-4 text-accent" />
              SQLite {active.version}
            </span>
            <Badge size="sm">{size(active.size)}</Badge>
            <Badge size="sm">journal {active.journalMode}</Badge>
            <Badge size="sm">{active.tables} tables</Badge>
          </div>
          <code className="block truncate text-xs text-foreground-muted" title={active.file}>{active.file}</code>
        </div>
      </Panel>

      <Panel
        title="External database connection"
        subtitle="Stored and testable here. The engine keeps using the local SQLite file until a PostgreSQL / MySQL adapter is enabled."
        actions={
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" icon={<Plug className="h-4 w-4" />} isLoading={testing} onClick={runTest}>
              Test connection
            </Button>
            <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save}>
              Save
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-6">
          {test && (
            <div className={`flex items-start gap-3 rounded-control border px-4 py-3 text-sm ${test.ok ? "border-success/40 bg-success/10" : "border-danger/40 bg-danger/10"}`}>
              {test.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />}
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground">{test.ok ? `Connected · ${test.server}` : "Connection failed"}</div>
                <div className="break-words text-foreground-muted">{test.ok ? test.detail : test.error}</div>
              </div>
              <span className="shrink-0 text-xs text-foreground-muted">{test.ms} ms</span>
            </div>
          )}

          <Section title="Connection" first>
            <div className="grid items-start gap-4 md:grid-cols-2">
              <Select label="Driver" value={s.driver} options={DRIVERS} onChange={(v) => set({ driver: v, port: data.defaultPorts[v] || s.port })} />
              {isSql && (
                <Select
                  label="Configure with"
                  value={s.mode}
                  options={[
                    { value: "fields", label: "Individual fields" },
                    { value: "url", label: "Connection URL" },
                  ]}
                  onChange={(v) => set({ mode: v })}
                />
              )}
              {!isSql && <Input label="Database file" value={s.file} placeholder="data/external.db" onChange={(v) => set({ file: v })} description="Absolute path or relative to the project root; opened read-only by the test" />}
            </div>
            {isSql && s.mode === "url" && (
              <Input label="Connection URL" type="text" value={s.url} placeholder={URL_HINT[s.driver as Driver]} onChange={(v) => set({ url: v })} description="The password inside the URL is masked once saved; leave the mask to keep it" />
            )}
            {isSql && s.mode === "fields" && (
              <div className="grid items-start gap-4 md:grid-cols-[minmax(0,1fr)_140px]">
                <Input label="Host" value={s.host} placeholder="db.example.com" onChange={(v) => set({ host: v })} />
                <Input label="Port" type="number" value={String(s.port)} onChange={(v) => set({ port: Number(v) })} />
                <Input label="Database" value={s.database} onChange={(v) => set({ database: v })} />
                {s.driver === "postgres" ? <Input label="Schema" value={s.schema} placeholder="public" onChange={(v) => set({ schema: v })} /> : <div />}
              </div>
            )}
          </Section>

          {isSql && s.mode === "fields" && (
            <Section title="Credentials">
              <div className="grid items-start gap-4 md:grid-cols-2">
                <Input label="User" value={s.user} autoComplete="off" onChange={(v) => set({ user: v })} />
                <Input
                  label="Password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  placeholder={s.hasPassword ? "•••••••• saved · type to replace" : ""}
                  onChange={(v) => (setPassword(v), setTest(null))}
                />
              </div>
              {s.hasPassword && (
                <div>
                  <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.put("/system/database", { clearPassword: true }), "Password removed")) && reload()}>
                    Remove saved password
                  </Button>
                </div>
              )}
            </Section>
          )}

          {isSql && (
            <Section title="TLS / SSL">
              <div className="grid items-start gap-4 md:grid-cols-2">
                <Select label="SSL mode" value={s.ssl.mode} options={SSL_MODES} onChange={(v) => setSsl({ mode: v })} />
              </div>
              {(s.ssl.mode === "verify-ca" || s.ssl.mode === "verify-full") && (
                <div className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">CA certificate (PEM)</span>
                  <CodeArea rows={5} value={s.ssl.ca} onChange={(v) => setSsl({ ca: v })} placeholder="-----BEGIN CERTIFICATE-----" />
                  <span className="text-xs text-foreground-muted">Leave empty to use the system trust store</span>
                </div>
              )}
            </Section>
          )}

          {isSql && (
            <Section title="Pool & timeouts">
              <div className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-5">
                <Input label="Min connections" type="number" value={String(s.pool.min)} onChange={(v) => setPool({ min: Number(v) })} />
                <Input label="Max connections" type="number" value={String(s.pool.max)} onChange={(v) => setPool({ max: Number(v) })} />
                <Input label="Idle timeout (ms)" type="number" value={String(s.pool.idleTimeoutMs)} onChange={(v) => setPool({ idleTimeoutMs: Number(v) })} />
                <Input label="Connect timeout (ms)" type="number" value={String(s.pool.connectionTimeoutMs)} onChange={(v) => setPool({ connectionTimeoutMs: Number(v) })} />
                <Input label="Statement timeout (ms)" type="number" value={String(s.statementTimeoutMs)} onChange={(v) => set({ statementTimeoutMs: Number(v) })} />
              </div>
            </Section>
          )}

          {isSql && (
            <Section title="Read replicas" hint="Same driver and credentials; reads are spread across them once the adapter is active">
              {s.replicas.map((r: any, i: number) => (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_120px_auto] items-end gap-2">
                  <Input size="sm" label={i === 0 ? "Host" : undefined} aria-label="Replica host" value={r.host} onChange={(v) => set({ replicas: s.replicas.map((x: any, j: number) => (j === i ? { ...x, host: v } : x)) })} />
                  <Input size="sm" label={i === 0 ? "Port" : undefined} aria-label="Replica port" type="number" value={String(r.port)} onChange={(v) => set({ replicas: s.replicas.map((x: any, j: number) => (j === i ? { ...x, port: Number(v) } : x)) })} />
                  <Button size="icon" variant="ghost" aria-label="Remove replica" className="h-(--ui-control-sm) w-(--ui-control-sm)" icon={<Trash2 className="h-4 w-4" />} onClick={() => set({ replicas: s.replicas.filter((_: any, j: number) => j !== i) })} />
                </div>
              ))}
              <div>
                <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => set({ replicas: [...s.replicas, { host: "", port: s.port }] })}>
                  Add replica
                </Button>
              </div>
            </Section>
          )}
        </div>
      </Panel>
    </div>
  );
}

function Section({ title, hint, first, children }: { title: string; hint?: string; first?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex flex-col gap-4 ${first ? "" : "border-t border-border pt-5"}`}>
      <div>
        <div className="text-sm font-semibold text-foreground">{title}</div>
        {hint && <div className="mt-0.5 text-xs text-foreground-muted">{hint}</div>}
      </div>
      {children}
    </div>
  );
}
