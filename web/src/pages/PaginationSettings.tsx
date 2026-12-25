import { useEffect, useState } from "react";
import { Badge, Box, Button, Code, Input, Link, Paragraph, Select, Text } from "@dem-ui/core/base";
import { Save } from "lucide-react";
import { useSchema } from "../App";
import { api, type PaginationSettings as PS } from "../lib/api";
import { Loading, Panel, useAction } from "../lib/ui";

export const COUNT_OPTIONS = [
  { value: "always", label: "Always (COUNT(*) on every query)" },
  { value: "onRequest", label: "On request (payload count: true)" },
  { value: "never", label: "Never" },
];
export const MODE_OPTIONS = [
  { value: "both", label: "Offset and cursor" },
  { value: "offset", label: "Offset only" },
  { value: "cursor", label: "Cursor only (keyset)" },
];

export function PaginationSettingsPanel() {
  const { pagination, models, reload } = useSchema();
  const [p, setP] = useState<PS | null>(null);
  const act = useAction();
  useEffect(() => {
    if (pagination) setP({ ...pagination.global });
  }, [pagination]);
  if (!p || !pagination) return <Loading />;
  const num = (k: keyof PS) => (v: string) => setP({ ...p, [k]: v === "" ? ("" as any) : Number(v) });
  const overridden = models.filter((m) => m.pagination && Object.keys(m.pagination).length);
  const save = async () => (await act(() => api.put("/system/settings/pagination", p), "Pagination saved · query cache cleared")) && reload();

  return (
    <Box className="flex flex-col gap-6">
      <Panel
        title="Default pagination"
        subtitle="Applies to every model, REST and GraphQL. Precedence: request limit → model override → these values. A request can never go above maxLimit."
        actions={<Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save}>Save</Button>}
      >
        <Box className="flex flex-col gap-5">
          <Box className="grid items-start gap-4 sm:grid-cols-3">
            <Input label="Default limit" type="number" value={String(p.defaultLimit)} onChange={num("defaultLimit")} description="Rows when the request sets no limit" />
            <Input label="Max limit" type="number" value={String(p.maxLimit)} onChange={num("maxLimit")} description={`Ceiling for any request (hard max ${pagination.hardMax})`} />
            <Input label="Include limit" type="number" value={String(p.includeLimit)} onChange={num("includeLimit")} description="Max items per to-many include, per record" />
          </Box>
          <Box className="grid items-start gap-4 sm:grid-cols-2">
            <Select label="Total count" value={p.countTotal} options={COUNT_OPTIONS} onChange={(v) => setP({ ...p, countTotal: v as PS["countTotal"] })} />
            <Select label="Pagination mode" value={p.mode} options={MODE_OPTIONS} onChange={(v) => setP({ ...p, mode: v as PS["mode"] })} />
          </Box>
          <Paragraph size="xs" isMuted className="leading-relaxed">
            Built-in values: {pagination.builtin.defaultLimit} / {pagination.builtin.maxLimit} / {pagination.builtin.includeLimit}, count {pagination.builtin.countTotal}, mode {pagination.builtin.mode}. Responses report what was applied in <Code className="text-foreground">meta.pagination</Code>, plus{" "}
            <Code className="text-foreground">meta.limitCapped</Code> and <Code className="text-foreground">meta.truncatedIncludes</Code> when a limit kicked in.
          </Paragraph>
        </Box>
      </Panel>

      <Panel title="Model overrides" subtitle="Set in Schema → model → Pagination. Empty fields inherit the defaults above.">
        {overridden.length === 0 ? (
          <Paragraph size="sm" isMuted>No model overrides the defaults.</Paragraph>
        ) : (
          <Box className="flex flex-col divide-y divide-border">
            {overridden.map((m) => (
              <Link key={m.name} href={`/schema/${m.name}`} variant="inherit" className="flex flex-wrap items-center gap-2 py-2.5 text-sm hover:opacity-90">
                <Text weight="medium" className="mr-2 text-foreground">{m.name}</Text>
                {Object.entries(m.pagination!).map(([k, v]) => (
                  <Badge key={k} variant="primary">
                    {k}: {typeof v === "object" ? `${(v as any).field} ${(v as any).direction}` : String(v)}
                  </Badge>
                ))}
              </Link>
            ))}
          </Box>
        )}
      </Panel>
    </Box>
  );
}
