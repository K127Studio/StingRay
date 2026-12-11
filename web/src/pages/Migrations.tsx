import { useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button } from "@dem-ui/core/base";
import { Accordion } from "@dem-ui/core/functional";
import { Download, FileCode2, Upload } from "lucide-react";
import { useSchema } from "../App";
import { api, download } from "../lib/api";
import { Code, CodeArea, Empty, fmtDate, Panel, useAction, useAsync } from "../lib/ui";

export function MigrationsPage() {
  const { data } = useAsync(() => api.get("/system/migrations"), []);
  const { reload } = useSchema();
  const [schemaText, setSchemaText] = useState("");
  const [report, setReport] = useState<any[] | null>(null);
  const act = useAction();

  const apply = async (dryRun: boolean) => {
    let schema;
    try {
      schema = JSON.parse(schemaText);
    } catch {
      return act(async () => {
        throw new Error("Invalid JSON");
      });
    }
    const r = await act(() => api.post("/system/schema/apply", { schema, dryRun }), dryRun ? undefined : "Schema applied");
    if (r) {
      setReport(r.report);
      if (!dryRun) reload();
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Migrations" subtitle={`Schema-as-code · ${data?.env ?? "…"} environment · files in migrations/ (SQL + declarative JSON)`}>
        <Button size="sm" variant="secondary" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download("/system/schema/export", "stingray.schema.json"))}>
          Export schema
        </Button>
      </TabHeading>

      <div className="grid gap-6 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <Panel title="History" subtitle="Every change made in the UI generates a versioned migration">
          {!data?.migrations?.length ? (
            <Empty icon={FileCode2} title="No migrations" />
          ) : (
            <div className="flex flex-col gap-2">
              {data.migrations.map((m: any) => (
                <Accordion
                  key={m.id}
                  title={
                    <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                      <Badge size="sm">#{m.id}</Badge>
                      <code className="text-sm break-all">{m.name}</code>
                      <span className="text-xs text-foreground-muted">{fmtDate(m.applied_at)}</span>
                    </span>
                  }
                >
                  <Code className="max-h-80 text-xs">{m.sql}</Code>
                </Accordion>
              ))}
            </div>
          )}
        </Panel>
        <Panel title="Sync environment" subtitle="development → staging → production: paste the schema exported from another environment">
          <div className="flex flex-col gap-3">
            <CodeArea value={schemaText} onChange={setSchemaText} rows={12} placeholder='{ "models": [...], "components": [...] }' />
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" onClick={() => apply(true)} disabled={!schemaText.trim()}>
                Preview (dry run)
              </Button>
              <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => apply(false)} disabled={!schemaText.trim()}>
                Apply
              </Button>
            </div>
            {report && (
              <div className="flex flex-col gap-2">
                {report.length === 0 && <div className="text-sm text-foreground-muted">No differences.</div>}
                {report.map((r) => (
                  <div key={r.model}>
                    <div className="mb-1 text-sm font-medium text-foreground">{r.model}</div>
                    <Code className="max-h-40 text-xs">{r.statements.join(";\n\n") || "-- no changes"}</Code>
                  </div>
                ))}
              </div>
            )}
          </div>
        </Panel>
      </div>
    </div>
  );
}
