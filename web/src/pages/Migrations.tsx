import { useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Code, Heading, Paragraph, Text } from "@dem-ui/core/base";
import { Accordion } from "@dem-ui/core/functional";
import { Download, FileCode2, Upload } from "lucide-react";
import { useSchema } from "../App";
import { Editable } from "../lib/access";
import { api, download } from "../lib/api";
import { CodeArea, Empty, fmtDate, Panel, useAction, useAsync } from "../lib/ui";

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
    <Box className="flex flex-col gap-6">
      <TabHeading title="Migrations" subtitle={`Schema-as-code · ${data?.env ?? "…"} environment · files in migrations/ (SQL + declarative JSON)`}>
        <Button size="sm" variant="secondary" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download("/system/schema/export", "stingray.schema.json"))}>
          Export schema
        </Button>
      </TabHeading>

      <Box className="grid gap-6 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <Panel title="History" subtitle="Every change made in the UI generates a versioned migration">
          {!data?.migrations?.length ? (
            <Empty icon={FileCode2} title="No migrations" />
          ) : (
            <Box className="flex flex-col gap-2">
              {data.migrations.map((m: any) => (
                <Accordion
                  key={m.id}
                  title={
                    <Text className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                      <Badge>#{m.id}</Badge>
                      <Code size="sm" className="break-all">{m.name}</Code>
                      <Text size="xs" isMuted>{fmtDate(m.applied_at)}</Text>
                    </Text>
                  }
                >
                  <Code isBlock className="max-h-80">{m.sql}</Code>
                </Accordion>
              ))}
            </Box>
          )}
        </Panel>
        <Editable section="schema"><Panel title="Sync environment" subtitle="development → staging → production: paste the schema exported from another environment">
          <Box className="flex flex-col gap-3">
            <CodeArea value={schemaText} onChange={setSchemaText} rows={12} placeholder='{ "models": [...], "components": [...] }' />
            <Box className="flex gap-2">
              <Button size="sm" variant="secondary" onClick={() => apply(true)} disabled={!schemaText.trim()}>
                Preview (dry run)
              </Button>
              <Button size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => apply(false)} disabled={!schemaText.trim()}>
                Apply
              </Button>
            </Box>
            {report && (
              <Box className="flex flex-col gap-2">
                {report.length === 0 && <Paragraph size="sm" isMuted>No differences.</Paragraph>}
                {report.map((r) => (
                  <Box key={r.model}>
                    <Heading level={3} size="sm" weight="medium" className="mb-1">{r.model}</Heading>
                    <Code isBlock className="max-h-40">{r.statements.join(";\n\n") || "-- no changes"}</Code>
                  </Box>
                ))}
              </Box>
            )}
          </Box>
        </Panel></Editable>
      </Box>
    </Box>
  );
}
