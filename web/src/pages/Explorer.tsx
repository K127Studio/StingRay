import { useEffect, useMemo, useRef, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Input, Select } from "@dem-ui/core/base";
import { Accordion, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { Play, Radio, Square } from "lucide-react";
import { useSchema } from "../App";
import { api, session } from "../lib/api";
import { Code, CodeArea, Panel, useAsync } from "../lib/ui";

export function ExplorerPage() {
  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="API Explorer" subtitle="Interactive client for POST /query, GraphQL playground, realtime stream and an always-in-sync OpenAPI 3.1 spec" />
      <Tabs defaultValue="rest" variant="enclosed">
        <TabsList>
          <TabsTrigger value="rest">REST · POST /query</TabsTrigger>
          <TabsTrigger value="graphql">GraphQL</TabsTrigger>
          <TabsTrigger value="realtime">Realtime</TabsTrigger>
          <TabsTrigger value="docs">OpenAPI</TabsTrigger>
        </TabsList>
        <TabsContent value="rest" keepMounted>
          <div className="pt-5">
            <RestConsole />
          </div>
        </TabsContent>
        <TabsContent value="graphql" keepMounted>
          <div className="pt-5">
            <GraphQLPlayground />
          </div>
        </TabsContent>
        <TabsContent value="realtime" keepMounted>
          <div className="pt-5">
            <Realtime />
          </div>
        </TabsContent>
        <TabsContent value="docs">
          <div className="pt-5">
            <OpenApiDocs />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

const METHODS = ["POST", "GET", "PATCH", "DELETE"].map((m) => ({ value: m, label: m }));

function restDefaults(models: ReturnType<typeof useSchema>["models"]) {
  const first = models[0];
  return {
    path: first ? `/api/${first.name}/query` : "/api/",
    payload: JSON.stringify(
      {
        where: first?.fields[0] ? { [first.fields[0].name]: { _null: false } } : {},
        select: first?.fields.slice(0, 3).map((f) => f.name),
        orderBy: [{ [first?.primaryKey ?? "id"]: "desc" }],
        include: Object.fromEntries((first?.relations ?? []).slice(0, 1).map((r) => [r.name, true])),
        limit: 10,
      },
      null,
      2,
    ),
  };
}

function RestConsole() {
  const { models } = useSchema();
  const [method, setMethod] = useState("POST");
  const [path, setPath] = useState(() => restDefaults(models).path);
  const [payload, setPayload] = useState(() => restDefaults(models).payload);
  const touched = useRef(false);
  useEffect(() => {
    if (touched.current || !models.length) return;
    const d = restDefaults(models);
    setPath(d.path);
    setPayload(d.payload);
  }, [models.length]);
  const [apiKey, setApiKey] = useState("");
  const [result, setResult] = useState<{ status: number; ms: number; body: string; headers: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (apiKey) headers["x-api-key"] = apiKey;
    else if (session.get()) headers.authorization = `Bearer ${session.get()!.accessToken}`;
    const t = performance.now();
    try {
      const res = await fetch(path, { method, headers, body: method === "GET" || method === "DELETE" ? undefined : payload });
      const text = await res.text();
      let body = text;
      try {
        body = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        /* not json */
      }
      const hdr = ["x-ratelimit-limit", "x-ratelimit-remaining"].map((h) => (res.headers.get(h) ? `${h}: ${res.headers.get(h)}` : "")).filter(Boolean).join(" · ");
      setResult({ status: res.status, ms: Math.round(performance.now() - t), body, headers: hdr });
    } catch (e) {
      setResult({ status: 0, ms: 0, body: String(e), headers: "" });
    }
    setBusy(false);
  };

  return (
    <div className="grid gap-6 xl:grid-cols-2">
      <Panel title="Request" subtitle="Ctrl+Enter to run">
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-[110px_minmax(0,1fr)] gap-2">
            <Select size="sm" value={method} onChange={setMethod} options={METHODS} />
            <Input size="sm" value={path} onChange={(v) => ((touched.current = true), setPath(v))} />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {models.map((m) => (
              <button key={m.name} onClick={() => ((touched.current = true), setMethod("POST"), setPath(`/api/${m.name}/query`))} className="rounded-badge border border-border px-2 py-0.5 text-xs text-foreground-muted hover:border-border-strong hover:text-foreground">
                {m.name}
              </button>
            ))}
          </div>
          <CodeArea value={payload} onChange={(v) => ((touched.current = true), setPayload(v))} rows={16} onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && run()} />
          <Input size="sm" label="API key (optional)" description="Empty = current admin session" value={apiKey} onChange={setApiKey} placeholder="sr_…" />
          <div>
            <Button icon={<Play className="h-4 w-4" />} onClick={run} isLoading={busy}>
              Run
            </Button>
          </div>
        </div>
      </Panel>
      <Panel
        title="Response"
        actions={
          result && (
            <div className="flex gap-1.5">
              <Badge size="sm" variant={result.status < 300 ? "success" : result.status < 500 ? "warning" : "danger"}>
                {result.status}
              </Badge>
              <Badge size="sm">{result.ms} ms</Badge>
            </div>
          )
        }
      >
        {result?.headers && <div className="mb-2 text-xs text-foreground-muted">{result.headers}</div>}
        <Code className="max-h-[560px] min-h-[300px]">{result?.body ?? "—"}</Code>
      </Panel>
    </div>
  );
}

function gqlDefault(models: ReturnType<typeof useSchema>["models"]) {
  const m = models[0];
  const rel = m?.relations.find((r) => r.type !== "morphTo");
  if (!m) return "{ _status }";
  const lines = [`query {`, `  ${m.name}(limit: 5, orderBy: { ${m.primaryKey}: "desc" }) {`, `    ${m.primaryKey}`, ...m.fields.slice(0, 3).map((f) => `    ${f.name}`)];
  if (rel) lines.push(`    ${rel.name} { ${models.find((x) => x.name === rel.target)?.primaryKey ?? "id"} }`);
  lines.push(`  }`, `}`);
  return lines.join("\n");
}

function GraphQLPlayground() {
  const { models } = useSchema();
  const [queryText, setQueryText] = useState(() => gqlDefault(models));
  const touched = useRef(false);
  useEffect(() => {
    if (!touched.current && models.length) setQueryText(gqlDefault(models));
  }, [models.length]);
  const [vars, setVars] = useState("{}");
  const [out, setOut] = useState("");
  const { data: sdl } = useAsync(() => api.text("/system/graphql/sdl"), [models.length]);
  const run = async () => {
    try {
      const r = await api.post("/graphql", { query: queryText, variables: JSON.parse(vars || "{}") });
      setOut(JSON.stringify(r, null, 2));
    } catch (e) {
      setOut(String(e));
    }
  };
  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_320px]">
      <Panel title="Query" actions={<Button size="sm" icon={<Play className="h-4 w-4" />} onClick={run}>Run</Button>}>
        <div className="flex flex-col gap-3">
          <CodeArea value={queryText} onChange={(v) => ((touched.current = true), setQueryText(v))} rows={18} onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && run()} />
          <span className="text-xs text-foreground-muted">Variables</span>
          <CodeArea value={vars} onChange={setVars} rows={3} />
        </div>
      </Panel>
      <Panel title="Result">
        <Code className="max-h-[560px] min-h-[300px]">{out || "—"}</Code>
      </Panel>
      <Panel title="Schema SDL" subtitle="Regenerated on every model save">
        <Code className="max-h-[540px] text-[11px]">{sdl ?? "…"}</Code>
      </Panel>
    </div>
  );
}

function Realtime() {
  const { models } = useSchema();
  const [selected, setSelected] = useState<string[]>([]);
  const [events, setEvents] = useState<string[]>([]);
  const [live, setLive] = useState(false);
  const src = useRef<EventSource | null>(null);
  useEffect(() => () => src.current?.close(), []);
  const start = () => {
    src.current?.close();
    const url = new URL("/realtime", window.location.origin);
    if (selected.length) url.searchParams.set("models", selected.join(","));
    url.searchParams.set("access_token", session.get()?.accessToken ?? "");
    const es = new EventSource(url);
    es.addEventListener("ready", (e) => setEvents((x) => [`ready ${(e as MessageEvent).data}`, ...x]));
    es.addEventListener("change", (e) => setEvents((x) => [JSON.stringify(JSON.parse((e as MessageEvent).data)), ...x].slice(0, 200)));
    es.onerror = () => setLive(false);
    src.current = es;
    setLive(true);
  };
  return (
    <Panel
      title="Server-Sent Events"
      subtitle="GET /realtime?models=… · create, update, delete filtered by permissions and RLS"
      actions={
        live ? (
          <Button size="sm" variant="secondary" icon={<Square className="h-4 w-4" />} onClick={() => (src.current?.close(), setLive(false))}>
            Stop
          </Button>
        ) : (
          <Button size="sm" icon={<Radio className="h-4 w-4" />} onClick={start}>
            Listen
          </Button>
        )
      }
    >
      <div className="flex flex-col gap-3">
        <div className="w-full max-w-96">
          <Select multiple size="sm" value={selected} onChange={setSelected} placeholder="All models" options={models.map((m) => ({ value: m.name, label: m.name }))} />
        </div>
        {live && (
          <Badge size="sm" variant="success" ping>
            listening
          </Badge>
        )}
        <Code className="max-h-[460px] min-h-[200px]">{events.length ? events.join("\n") : "Edit a record in another tab to see events here."}</Code>
      </div>
    </Panel>
  );
}

function OpenApiDocs() {
  const { data } = useAsync(() => api.get("/openapi.json"), []);
  const grouped = useMemo(() => {
    const out: Record<string, { method: string; path: string; op: any }[]> = {};
    for (const [path, item] of Object.entries<any>(data?.paths ?? {})) {
      for (const [method, op] of Object.entries<any>(item)) {
        const tag = op.tags?.[0] ?? "other";
        (out[tag] ??= []).push({ method, path, op });
      }
    }
    return out;
  }, [data]);
  if (!data) return <div className="text-foreground-muted">Loading…</div>;
  const color: Record<string, string> = { get: "text-sky-300", post: "text-emerald-300", patch: "text-amber-300", delete: "text-rose-300" };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3 text-sm text-foreground-muted">
        <Badge variant="primary">OpenAPI {data.openapi}</Badge>
        {data.info.description}
        <a href="/openapi.json" target="_blank" className="text-accent">
          /openapi.json
        </a>
      </div>
      {Object.entries(grouped).map(([tag, ops]) => (
        <Accordion key={tag} title={<span className="font-medium">{tag} <span className="text-xs text-foreground-muted">· {ops.length} endpoints</span></span>}>
          <div className="flex flex-col divide-y divide-border">
            {ops.map(({ method, path, op }) => (
              <div key={method + path} className="flex items-baseline gap-3 py-2 text-sm">
                <span className={`sr-code w-14 shrink-0 font-semibold uppercase ${color[method] ?? ""}`}>{method}</span>
                <code className="text-foreground">{path}</code>
                <span className="truncate text-foreground-muted">{op.summary}</span>
              </div>
            ))}
          </div>
        </Accordion>
      ))}
      <Panel title="Schemas">
        <div className="flex flex-wrap gap-1.5">
          {Object.keys(data.components.schemas).map((s) => (
            <Badge key={s} size="sm">
              {s}
            </Badge>
          ))}
        </div>
      </Panel>
    </div>
  );
}
