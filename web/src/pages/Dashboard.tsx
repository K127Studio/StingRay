import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Code, Link, List, ListItem, Paragraph, Progress, Text } from "@dem-ui/core/base";
import { Activity, Boxes, ClipboardCheck, Database, Gauge, Plug, RefreshCw, Users, Webhook, Zap } from "lucide-react";
import { useAccess } from "../lib/access";
import { api } from "../lib/api";
import { Empty, fmtDate, Loading, Panel, Stat, useAction, useAsync } from "../lib/ui";

export function Dashboard() {
  const { data, reload } = useAsync(() => api.get("/system/overview"), []);
  const act = useAction();
  const access = useAccess();
  if (!data) return <Loading />;
  const hitPct = Math.round((data.cache.hitRate ?? 0) * 100);
  const totalRows = data.models.reduce((s: number, m: any) => s + m.rows, 0);
  const d = data.deliveries ?? {};

  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Overview" subtitle={`${data.env} environment · ${data.database === "postgres" ? "PostgreSQL" : "local SQLite"} database`}>
        <Button variant="secondary" size="sm" icon={<RefreshCw className="h-4 w-4" />} onClick={reload}>
          Refresh
        </Button>
      </TabHeading>

      <Box className={`grid grid-cols-2 gap-4 ${data.review ? "lg:grid-cols-3 2xl:grid-cols-5" : "lg:grid-cols-4"}`}>
        <Stat label="Data model" value={data.models.length} hint={`${totalRows.toLocaleString("en-US")} total records`} icon={Boxes} />
        <Stat label="Cache hit-rate" value={`${hitPct}%`} hint={`${data.cache.hits} hit · ${data.cache.misses} miss · ${data.cache.entries} entries`} icon={Zap} />
        <Stat label="Users" value={data.counts.users} hint={`${data.counts.apiKeys} API keys`} icon={Users} />
        <Stat label="Webhooks" value={data.counts.webhooks} hint={`${d.success ?? 0} ok · ${d.retrying ?? 0} retry · ${d.failed ?? 0} failed`} icon={Webhook} />
        {data.review && access.canView("content") && (
          <Link href="/review" variant="inherit" className="block">
            <Stat
              label="Review"
              value={data.review.waiting}
              hint={`waiting for approval · ${data.review.scheduled} scheduled${data.review.nextAt ? `, next ${fmtDate(data.review.nextAt)}` : ""}`}
              icon={ClipboardCheck}
            />
          </Link>
        )}
      </Box>

      <Box className="grid gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <Panel
          title="Data model"
          subtitle="Rows, cache and options per model"
          actions={
            access.canView("schema") && <Button size="sm" variant="secondary" href="/schema">
              Schema builder
            </Button>
          }
        >
          {data.models.length === 0 ? (
            <Empty icon={Database} title="No models yet">
              Create the first one in the <Link href="/schema">schema builder</Link> or import existing tables via introspection.
            </Empty>
          ) : (
            <Box className="flex flex-col divide-y divide-border">
              {data.models.map((m: any) => {
                const pm = data.cache.perModel?.[m.name];
                const total = pm ? pm.hits + pm.misses : 0;
                const rate = total ? pm.hits / total : 0;
                return (
                  <Link key={m.name} href={`/content/${m.name}`} variant="inherit" className="flex items-center gap-4 py-3 hover:opacity-90">
                    <Box className="min-w-0 flex-1">
                      <Box className="flex items-center gap-2 font-medium text-foreground">
                        {m.name}
                        {m.introspected && <Badge>introspected</Badge>}
                        {m.softDelete && <Badge>soft delete</Badge>}
                      </Box>
                      <Paragraph size="xs" isMuted>{m.rows.toLocaleString("en-US")} records</Paragraph>
                    </Box>
                    <Box className="w-40">
                      {m.cache.enabled ? (
                        <Progress label={`cache ${m.cache.ttl}s`} value={rate * 100} showValue />
                      ) : (
                        <Text size="xs" isMuted>cache off</Text>
                      )}
                    </Box>
                  </Link>
                );
              })}
            </Box>
          )}
        </Panel>

        <Box className="flex flex-col gap-6">
          <Panel title="Recent activity" subtitle="Revision history">
            {data.recent.length === 0 ? (
              <Paragraph size="sm" isMuted>No changes yet.</Paragraph>
            ) : (
              <List className="flex flex-col gap-2.5">
                {data.recent.map((r: any) => (
                  <ListItem key={r.id} className="flex items-center gap-3 text-sm">
                    <Activity className="h-3.5 w-3.5 shrink-0 text-accent" />
                    <Text isTruncated className="min-w-0 flex-1 text-foreground">
                      <Text isMuted>{r.action}</Text> {r.model} #{r.record_id}
                    </Text>
                    <Text size="xs" isMuted className="shrink-0">{fmtDate(r.created_at)}</Text>
                  </ListItem>
                ))}
              </List>
            )}
          </Panel>
          <Panel
            title="Cache"
            subtitle={`${data.cache.sets} writes · ${data.cache.invalidations} invalidations`}
            actions={
              access.canEdit("settings") && <Button size="sm" variant="ghost" icon={<Gauge className="h-4 w-4" />} onClick={async () => (await act(() => api.post("/system/cache/clear"), "Cache cleared")) && reload()}>
                Clear
              </Button>
            }
          >
            <Paragraph size="sm" isMuted>
              Keys = SHA-256 of the normalized payload (sorted keys) + identity. Tag-based invalidation per model, including relations loaded with <Code className="text-foreground">include</Code>.
            </Paragraph>
          </Panel>
          <Panel title="Extensions" subtitle="Lifecycle hooks loaded from extensions/hooks">
            {data.hooks.length === 0 ? (
              <Paragraph size="sm" isMuted>No hooks.</Paragraph>
            ) : (
              <Box className="flex flex-wrap gap-1.5">
                {data.hooks.map((h: any, i: number) => (
                  <Badge key={i} icon={<Plug className="h-3 w-3" />}>
                    {h.model}.{h.hook}
                  </Badge>
                ))}
              </Box>
            )}
          </Panel>
        </Box>
      </Box>
    </Box>
  );
}
