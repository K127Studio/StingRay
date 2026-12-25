import { useEffect, useMemo, useRef, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Code, Input, Link, Paragraph, Select, Text } from "@dem-ui/core/base";
import { Accordion, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { Play, Radio, Square } from "lucide-react";
import { useSchema } from "../App";
import { api, apiUrl, session } from "../lib/api";
import { CodeArea, Loading, Panel, useAsync } from "../lib/ui";

export function ExplorerPage() {
  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="API Explorer" subtitle="Interactive client for POST /query, GraphQL playground, realtime stream and an always-in-sync OpenAPI 3.1 spec" />
      <Tabs defaultValue="rest" variant="enclosed">
        <TabsList>
          <TabsTrigger value="rest">REST · POST /query</TabsTrigger>
          <TabsTrigger value="graphql">GraphQL</TabsTrigger>
          <TabsTrigger value="realtime">Realtime</TabsTrigger>
          <TabsTrigger value="docs">OpenAPI</TabsTrigger>
        </TabsList>
        <TabsContent value="rest" keepMounted>
          <RestConsole />
        </TabsContent>
        <TabsContent value="graphql" keepMounted>
          <GraphQLPlayground />
        </TabsContent>
        <TabsContent value="realtime" keepMounted>
          <Realtime />
        </TabsContent>
        <TabsContent value="docs">
          <OpenApiDocs />
        </TabsContent>
      </Tabs>
    </Box>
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
    <Box className="grid gap-6 xl:grid-cols-2">
      <Panel title="Request" subtitle="Ctrl+Enter to run">
        <Box className="flex flex-col gap-3">
          <Box className="grid grid-cols-[110px_minmax(0,1fr)] gap-2">
            <Select size="sm" value={method} onChange={setMethod} options={METHODS} />
            <Input size="sm" value={path} onChange={(v) => ((touched.current = true), setPath(v))} />
          </Box>
          <Box className="flex flex-wrap gap-1.5">
            {models.map((m) => (
              <Button key={m.name} variant="chip" size="chip" className="rounded-badge" onClick={() => ((touched.current = true), setMethod("POST"), setPath(`/api/${m.name}/query`))}>
                {m.name}
              </Button>
            ))}
          </Box>
          <CodeArea value={payload} onChange={(v) => ((touched.current = true), setPayload(v))} rows={16} onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && run()} />
          <Input size="sm" label="API key (optional)" description="Empty = current admin session" value={apiKey} onChange={setApiKey} placeholder="sr_…" />
          <Box>
            <Button icon={<Play className="h-4 w-4" />} onClick={run} isLoading={busy}>
              Run
            </Button>
          </Box>
        </Box>
      </Panel>
      <Panel
        title="Response"
        actions={
          result && (
            <Box className="flex gap-1.5">
              <Badge variant={result.status < 300 ? "success" : result.status < 500 ? "warning" : "danger"}>
                {result.status}
              </Badge>
              <Badge>{result.ms} ms</Badge>
            </Box>
          )
        }
      >
        {result?.headers && <Paragraph size="xs" isMuted className="mb-2">{result.headers}</Paragraph>}
        <Code isBlock className="max-h-[560px] min-h-[300px]">{result?.body ?? "—"}</Code>
      </Panel>
    </Box>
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
    <Box className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_320px]">
      <Panel title="Query" actions={<Button size="sm" icon={<Play className="h-4 w-4" />} onClick={run}>Run</Button>}>
        <Box className="flex flex-col gap-3">
          <CodeArea value={queryText} onChange={(v) => ((touched.current = true), setQueryText(v))} rows={18} onKeyDown={(e) => e.key === "Enter" && (e.ctrlKey || e.metaKey) && run()} />
          <CodeArea label="Variables" value={vars} onChange={setVars} rows={3} />
        </Box>
      </Panel>
      <Panel title="Result">
        <Code isBlock className="max-h-[560px] min-h-[300px]">{out || "—"}</Code>
      </Panel>
      <Panel title="Schema SDL" subtitle="Regenerated on every model save">
        <Code isBlock className="max-h-[540px]">{sdl ?? "…"}</Code>
      </Panel>
    </Box>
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
    const url = new URL(apiUrl("/realtime"), window.location.origin);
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
      <Box className="flex flex-col gap-3">
        <Box className="w-full max-w-96">
          <Select multiple size="sm" value={selected} onChange={setSelected} placeholder="All models" options={models.map((m) => ({ value: m.name, label: m.name }))} />
        </Box>
        {live && (
          <Badge variant="success" ping>
            listening
          </Badge>
        )}
        <Code isBlock className="max-h-[460px] min-h-[200px]">{events.length ? events.join("\n") : "Edit a record in another tab to see events here."}</Code>
      </Box>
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
  if (!data) return <Loading />;
  const color: Record<string, string> = { get: "text-sky-300", post: "text-emerald-300", patch: "text-amber-300", delete: "text-rose-300" };
  return (
    <Box className="flex flex-col gap-4">
      <Box className="flex flex-wrap items-center gap-3 text-sm text-foreground-muted">
        <Badge variant="primary">OpenAPI {data.openapi}</Badge>
        {data.info.description}
        <Link href={apiUrl("/openapi.json")} isExternal>
          /openapi.json
        </Link>
      </Box>
      {Object.entries(grouped).map(([tag, ops]) => (
        <Accordion key={tag} title={<Text weight="medium">{tag} <Text size="xs" isMuted>· {ops.length} endpoints</Text></Text>}>
          <Box className="flex flex-col divide-y divide-border">
            {ops.map(({ method, path, op }) => (
              <Box key={method + path} className="flex items-baseline gap-3 py-2 text-sm">
                <Text isMono isUppercase weight="semibold" className={`w-14 shrink-0 text-[12.5px] ${color[method] ?? ""}`}>{method}</Text>
                <Code className="text-foreground">{path}</Code>
                <Text isTruncated isMuted>{op.summary}</Text>
              </Box>
            ))}
          </Box>
        </Accordion>
      ))}
      <Panel title="Schemas">
        <Box className="flex flex-wrap gap-1.5">
          {Object.keys(data.components.schemas).map((s) => (
            <Badge key={s}>
              {s}
            </Badge>
          ))}
        </Box>
      </Panel>
    </Box>
  );
}
