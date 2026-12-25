import { useEffect, useState } from "react";
import { Badge, Box, Button, Paragraph, Select, Switch } from "@dem-ui/core/base";
import { DataTable } from "@dem-ui/core/functional";
import { Save, Sparkles } from "lucide-react";
import { useAccess } from "../lib/access";
import { api } from "../lib/api";
import { Loading, Panel, useAction, useAsync, useToast } from "../lib/ui";
import { ChoiceFields, type Choice, type SecretInput } from "./EmailSettings";

type Provider = Choice & { can: ("generate" | "translate")[] };

const thousands = (n: number) => n.toLocaleString("en");

export function AiSettings() {
  const { data, reload } = useAsync(() => api.get("/system/ai"), []);
  const [cfg, setCfg] = useState<any>(null);
  const [secrets, setSecrets] = useState<Record<string, Record<string, SecretInput>>>({});
  const [busy, setBusy] = useState("");
  const edit = useAccess().canEdit("settings");
  const act = useAction();
  const toast = useToast();
  useEffect(() => {
    if (data) {
      setCfg(structuredClone(data.config));
      setSecrets({});
    }
  }, [data]);
  if (!cfg) return <Loading />;
  const providers: Provider[] = data.providers;
  const byId = (id: string) => providers.find((p) => p.id === id);
  const first = byId(cfg.provider)!;
  const second = byId(cfg.fallback);
  const input = { enabled: cfg.enabled, provider: cfg.provider, fallback: cfg.fallback, providers: cfg.providers, secrets };

  const save = async () => {
    setBusy("save");
    const done = await act(() => api.put("/system/ai", input), "AI settings saved");
    setBusy("");
    if (done) reload();
  };
  const test = async (provider: string) => {
    setBusy(provider);
    const r: any = await act(() => api.post("/system/ai/test", { provider, input }));
    if (r) toast("ok", `"${r.sample}" in Italian: "${r.output}" · ${(r.ms / 1000).toFixed(1)} s`);
    setBusy("");
  };
  const form = (p: Provider) => (
    <Box className="flex flex-col gap-4">
      <Paragraph size="sm" isMuted>{p.summary}</Paragraph>
      <ChoiceFields
        fields={p.fields}
        values={cfg.providers[p.id]}
        states={cfg.secrets[p.id]}
        secrets={secrets[p.id]}
        onValue={(k, v) => setCfg((c: any) => ({ ...c, providers: { ...c.providers, [p.id]: { ...c.providers[p.id], [k]: v } } }))}
        onSecret={(k, v) => setSecrets((s) => ({ ...s, [p.id]: { ...s[p.id], [k]: v } }))}
      />
      {edit && (
        <Button size="sm" variant="secondary" className="self-start" icon={<Sparkles className="h-4 w-4" />} isLoading={busy === p.id} disabled={!!busy} onClick={() => test(p.id)}>
          Test {p.label}
        </Button>
      )}
    </Box>
  );

  return (
    <Box className="flex flex-col gap-6">
      <Panel
        title="AI"
        subtitle="One place for the AI that apps and extensions use to write and translate. They never see the key. Secrets are stored encrypted and never shown again."
        actions={edit && <Button size="sm" icon={<Save className="h-4 w-4" />} isLoading={busy === "save"} onClick={save}>Save</Button>}
      >
        <Box className="flex flex-col gap-5" inert={!edit}>
          <Box className="flex flex-wrap items-center justify-between gap-3">
            <Switch checked={!!cfg.enabled} onChange={(v) => setCfg({ ...cfg, enabled: v })} label="Use the AI" description={cfg.enabled ? "On: apps with the permission can use it" : "Off: nothing is sent to any provider"} />
            {cfg.problems?.length ? <Badge variant="warning">{cfg.problems[0]}</Badge> : <Badge variant="success">Ready</Badge>}
          </Box>
          <Select label="Provider" value={cfg.provider} options={providers.map((p) => ({ value: p.id, label: p.label }))} onChange={(v) => setCfg({ ...cfg, provider: v, fallback: cfg.fallback === v ? "none" : cfg.fallback })} />
          {form(first)}
        </Box>
      </Panel>

      <Panel title="Second provider" subtitle="Asked when the first one fails, or when it only translates and a text has to be written">
        <Box className="flex flex-col gap-5" inert={!edit}>
          <Select label="Provider" value={cfg.fallback} options={[{ value: "none", label: "None" }, ...providers.filter((p) => p.id !== cfg.provider).map((p) => ({ value: p.id, label: p.label }))]} onChange={(v) => setCfg({ ...cfg, fallback: v })} />
          {second && form(second)}
        </Box>
      </Panel>

      <Panel title="Used so far" subtitle="Counted here, by month. Providers bill by their own count.">
        <DataTable
          data={data.usage}
          keyExtractor={(u: any) => [u.month, u.provider, u.model, u.source].join()}
          density="compact"
          emptyState="Nothing yet."
          columns={[
            { key: "month", header: "Month" },
            { key: "source", header: "Used by" },
            { key: "provider", header: "Provider", render: (u: any) => byId(u.provider)?.label ?? u.provider },
            { key: "model", header: "Model", render: (u: any) => u.model || "—" },
            { key: "requests", header: "Requests", render: (u: any) => thousands(u.requests) },
            { key: "input", header: "Tokens in", render: (u: any) => thousands(u.input) },
            { key: "output", header: "Tokens out", render: (u: any) => thousands(u.output) },
          ]}
        />
      </Panel>
    </Box>
  );
}
