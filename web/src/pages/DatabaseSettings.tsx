import { useEffect, useState } from "react";
import { FormNote } from "@dem-ui/core/ui";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { Badge, Box, Button, Checkbox, Code, Heading, Input, Paragraph, Section, Select, Text } from "@dem-ui/core/base";
import { ArrowRightLeft, CheckCircle2, Database, Plug, Plus, Save, Trash2, XCircle } from "lucide-react";
import { useSchema } from "../App";
import { api } from "../lib/api";
import { CodeArea, Loading, Panel, useAction, useAsync } from "../lib/ui";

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
  const [moving, setMoving] = useState<"postgres" | "sqlite" | null>(null);
  const [change, setChange] = useState<Change | null>(null);
  const schema = useSchema();
  const act = useAction();
  const working = change?.state === "working";

  // While the data moves: ask how far it is.
  useEffect(() => {
    if (!working) return;
    const timer = setInterval(async () => {
      const next = await api.get<Change>("/system/database/switch").catch(() => null);
      if (!next) return;
      setChange(next);
      if (next.state !== "working") {
        reload();
        schema.reload();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [working]);

  useEffect(() => {
    if (data) {
      setS(structuredClone(data.settings));
      setPassword("");
      setChange(data.change);
    }
  }, [data]);
  if (!data || !s) return <Loading />;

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

  // What is tested and saved is what the data moves to.
  const saveAndMove = async () => {
    if (await act(() => api.put("/system/database", payload()))) setMoving("postgres");
  };

  return (
    <Box className="flex flex-col gap-6">
      {moving && <MoveDialog to={moving} hasLocalFile={data.localFile} onClose={() => setMoving(null)} onStarted={(c) => (setMoving(null), setChange(c))} />}
      <Panel title="Active database" subtitle={data.fixed ? "Set by STINGRAY_DB: change it there" : "Everything Stingray keeps is in here"}
        actions={
          active.driver === "postgres" && !data.fixed && (
            <Button size="sm" variant="secondary" icon={<ArrowRightLeft className="h-4 w-4" />} disabled={working} onClick={() => setMoving("sqlite")}>
              Move to SQLite
            </Button>
          )
        }>
        <Box className="flex flex-col gap-3 text-sm">
          <Box className="flex flex-wrap items-center gap-2">
            <Text weight="medium" className="mr-2 flex items-center gap-2 text-foreground">
              <Database className="h-4 w-4 text-accent" />
              {active.driver === "postgres" ? "PostgreSQL" : "SQLite"} {active.version}
            </Text>
            <Badge>{size(active.size)}</Badge>
            <Badge>{active.tables} tables</Badge>
          </Box>
          <Code isTruncated size="xs" isMuted className="block" title={active.place}>{active.place}</Code>
          <ChangeStatus change={change} />
        </Box>
      </Panel>

      <Panel
        title="External database connection"
        subtitle={s.driver === "postgres" ? "Test it, save it, then move the data there" : "This connection can only be tested: Stingray runs on SQLite or PostgreSQL"}
        actions={
          <Box className="flex gap-2">
            <Button size="sm" variant="secondary" icon={<Plug className="h-4 w-4" />} isLoading={testing} onClick={runTest}>
              Test connection
            </Button>
            <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save}>
              Save
            </Button>
            {active.driver === "sqlite" && !data.fixed && s.driver === "postgres" && (
              <Button size="sm" variant="secondary" icon={<ArrowRightLeft className="h-4 w-4" />} disabled={working} onClick={saveAndMove}>
                Move to PostgreSQL
              </Button>
            )}
          </Box>
        }
      >
        <Box className="flex flex-col gap-6">
          {test && (
            <FormNote tone={test.ok ? "info" : "danger"} className={`flex items-start gap-3 px-4 py-3 ${test.ok ? "border-success/40 bg-success/10" : ""}`}>
              {test.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />}
              <Box className="min-w-0 flex-1">
                <Text as="div" weight="medium" className="text-foreground">{test.ok ? `Connected · ${test.server}` : "Connection failed"}</Text>
                <Text as="div" isMuted className="break-words">{test.ok ? test.detail : test.error}</Text>
              </Box>
              <Text size="xs" isMuted className="shrink-0">{test.ms} ms</Text>
            </FormNote>
          )}

          <FormSection title="Connection" first>
            <Box className="grid items-start gap-4 md:grid-cols-2">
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
            </Box>
            {isSql && s.mode === "url" && (
              <Input label="Connection URL" type="text" value={s.url} placeholder={URL_HINT[s.driver as Driver]} onChange={(v) => set({ url: v })} description="The password inside the URL is masked once saved; leave the mask to keep it" />
            )}
            {isSql && s.mode === "fields" && (
              <Box className="grid items-start gap-4 md:grid-cols-[minmax(0,1fr)_140px]">
                <Input label="Host" value={s.host} placeholder="db.example.com" onChange={(v) => set({ host: v })} />
                <Input label="Port" type="number" value={String(s.port)} onChange={(v) => set({ port: Number(v) })} />
                <Input label="Database" value={s.database} onChange={(v) => set({ database: v })} />
                {s.driver === "postgres" ? <Input label="Schema" value={s.schema} placeholder="public" onChange={(v) => set({ schema: v })} /> : <Box />}
              </Box>
            )}
          </FormSection>

          {isSql && s.mode === "fields" && (
            <FormSection title="Credentials">
              <Box className="grid items-start gap-4 md:grid-cols-2">
                <Input label="User" value={s.user} autoComplete="off" onChange={(v) => set({ user: v })} />
                <Input
                  label="Password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  placeholder={s.hasPassword ? "•••••••• saved · type to replace" : ""}
                  onChange={(v) => (setPassword(v), setTest(null))}
                />
              </Box>
              {s.hasPassword && (
                <Box>
                  <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.put("/system/database", { clearPassword: true }), "Password removed")) && reload()}>
                    Remove saved password
                  </Button>
                </Box>
              )}
            </FormSection>
          )}

          {isSql && (
            <FormSection title="TLS / SSL">
              <Box className="grid items-start gap-4 md:grid-cols-2">
                <Select label="SSL mode" value={s.ssl.mode} options={SSL_MODES} onChange={(v) => setSsl({ mode: v })} />
              </Box>
              {(s.ssl.mode === "verify-ca" || s.ssl.mode === "verify-full") && (
                <CodeArea label="CA certificate (PEM)" description="Leave empty to use the system trust store" rows={5} value={s.ssl.ca} onChange={(v) => setSsl({ ca: v })} placeholder="-----BEGIN CERTIFICATE-----" />
              )}
            </FormSection>
          )}

          {isSql && (
            <FormSection title="Pool & timeouts">
              <Box className="grid items-start gap-4 sm:grid-cols-2 xl:grid-cols-5">
                <Input label="Min connections" type="number" value={String(s.pool.min)} onChange={(v) => setPool({ min: Number(v) })} />
                <Input label="Max connections" type="number" value={String(s.pool.max)} onChange={(v) => setPool({ max: Number(v) })} />
                <Input label="Idle timeout (ms)" type="number" value={String(s.pool.idleTimeoutMs)} onChange={(v) => setPool({ idleTimeoutMs: Number(v) })} />
                <Input label="Connect timeout (ms)" type="number" value={String(s.pool.connectionTimeoutMs)} onChange={(v) => setPool({ connectionTimeoutMs: Number(v) })} />
                <Input label="Statement timeout (ms)" type="number" value={String(s.statementTimeoutMs)} onChange={(v) => set({ statementTimeoutMs: Number(v) })} />
              </Box>
            </FormSection>
          )}

          {isSql && s.replicas.length > 0 && (
            <FormSection title="Read replicas" hint="Kept, but not used yet: every query goes to the main server">
              {s.replicas.map((r: any, i: number) => (
                <Box key={i} className="grid grid-cols-[minmax(0,1fr)_120px_auto] items-end gap-2">
                  <Input size="sm" label={i === 0 ? "Host" : undefined} aria-label="Replica host" value={r.host} onChange={(v) => set({ replicas: s.replicas.map((x: any, j: number) => (j === i ? { ...x, host: v } : x)) })} />
                  <Input size="sm" label={i === 0 ? "Port" : undefined} aria-label="Replica port" type="number" value={String(r.port)} onChange={(v) => set({ replicas: s.replicas.map((x: any, j: number) => (j === i ? { ...x, port: Number(v) } : x)) })} />
                  <Button size="icon-sm" variant="ghost" aria-label="Remove replica" icon={<Trash2 className="h-4 w-4" />} onClick={() => set({ replicas: s.replicas.filter((_: any, j: number) => j !== i) })} />
                </Box>
              ))}
              <Box>
                <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => set({ replicas: [...s.replicas, { host: "", port: s.port }] })}>
                  Add replica
                </Button>
              </Box>
            </FormSection>
          )}
        </Box>
      </Panel>
    </Box>
  );
}

interface Change {
  state: "idle" | "working" | "done" | "failed";
  step?: string;
  rows?: number;
  error?: string;
  report?: { tables: number; rows: number; notes: string[] };
}

function ChangeStatus({ change }: { change: Change | null }) {
  if (!change || change.state === "idle") return null;
  if (change.state === "working")
    return (
      <FormNote tone="info">
        {change.step}
        {change.rows ? ` · ${change.rows.toLocaleString("en-GB")} rows` : ""}. Content can be read, not changed, until this ends.
      </FormNote>
    );
  if (change.state === "failed") return <FormNote tone="danger">The database was not changed: {change.error}</FormNote>;
  return (
    <FormNote tone="info">
      <Text as="div">{change.report ? `Moved: ${change.report.rows.toLocaleString("en-GB")} rows in ${change.report.tables} tables, counted on both sides. The old database is still there, as it was.` : "Now on the data that was already there."}</Text>
      {change.report?.notes.map((n) => (
        <Text as="div" key={n} isMuted className="mt-1 break-words">{n}</Text>
      ))}
    </FormNote>
  );
}

function MoveDialog({ to, hasLocalFile, onClose, onStarted }: { to: "postgres" | "sqlite"; hasLocalFile: boolean; onClose: () => void; onStarted: (c: Change) => void }) {
  const [what, setWhat] = useState("copy");
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState<{ message: string; occupied: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const name = to === "postgres" ? "PostgreSQL" : "SQLite";
  const start = async () => {
    setBusy(true);
    try {
      onStarted(await api.post<Change>("/system/database/switch", { to, data: what, replace }));
    } catch (e: any) {
      setError({ message: e.message, occupied: !!e.details?.occupied });
    }
    setBusy(false);
  };
  return (
    <Modal isOpen onClose={onClose} size="md">
      <ModalHeader>Move to {name}</ModalHeader>
      <ModalBody>
        <Box className="flex flex-col gap-4">
          <Select
            label="Data"
            value={what}
            options={[
              { value: "copy", label: "Copy everything there" },
              ...(to === "postgres" || hasLocalFile ? [{ value: "keep", label: to === "postgres" ? "Use the Stingray already in that database" : "Use the SQLite file as it was left" }] : []),
            ]}
            onChange={(v) => (setWhat(v), setError(null))}
          />
          <Paragraph size="sm" isMuted>
            {what === "copy"
              ? "Every table is copied and counted on both sides; only then the server changes over. Meanwhile content can be read but not changed. The database in use now stays as it is."
              : "Nothing is copied: what was written in the database in use now will not be there. Users and passwords are the ones of the other database."}
          </Paragraph>
          {error && <FormNote tone="danger">{error.message}</FormNote>}
          {what === "copy" && error?.occupied && <Checkbox checked={replace} onChange={setReplace} label="Delete the Stingray data that is there and replace it" />}
        </Box>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button isLoading={busy} onClick={start}>
          {what === "copy" ? "Copy and move" : "Move"}
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function FormSection({ title, hint, first, children }: { title: string; hint?: string; first?: boolean; children: React.ReactNode }) {
  return (
    <Section className={`flex flex-col gap-4 ${first ? "" : "border-t border-border pt-5"}`}>
      <Box>
        <Heading level={4} size="sm">{title}</Heading>
        {hint && <Paragraph size="xs" isMuted className="mt-0.5">{hint}</Paragraph>}
      </Box>
      {children}
    </Section>
  );
}
