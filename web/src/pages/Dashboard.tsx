import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button } from "@dem-ui/core/base";
import { Activity, Boxes, ClipboardCheck, Database, Gauge, Plug, RefreshCw, Users, Webhook, Zap } from "lucide-react";
import { api } from "../lib/api";
import { RouterLink } from "../lib/router";
import { Empty, fmtDate, Panel, Stat, useAction, useAsync } from "../lib/ui";

export function Dashboard() {
  const { data, reload } = useAsync(() => api.get("/system/overview"), []);
  const act = useAction();
  if (!data) return <div className="text-foreground-muted">Loading…</div>;
  const hitPct = Math.round((data.cache.hitRate ?? 0) * 100);
  const totalRows = data.models.reduce((s: number, m: any) => s + m.rows, 0);
  const d = data.deliveries ?? {};

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Overview" subtitle={`${data.env} environment · local SQLite database`}>
        <Button variant="secondary" size="sm" icon={<RefreshCw className="h-4 w-4" />} onClick={reload}>
          Refresh
        </Button>
      </TabHeading>

      <div className={`grid grid-cols-2 gap-4 ${data.review ? "lg:grid-cols-3 2xl:grid-cols-5" : "lg:grid-cols-4"}`}>
        <Stat label="Data model" value={data.models.length} hint={`${totalRows.toLocaleString("en-US")} total records`} icon={Boxes} />
        <Stat label="Cache hit-rate" value={`${hitPct}%`} hint={`${data.cache.hits} hit · ${data.cache.misses} miss · ${data.cache.entries} entries`} icon={Zap} />
        <Stat label="Users" value={data.counts.users} hint={`${data.counts.apiKeys} API keys`} icon={Users} />
        <Stat label="Webhooks" value={data.counts.webhooks} hint={`${d.success ?? 0} ok · ${d.retrying ?? 0} retry · ${d.failed ?? 0} failed`} icon={Webhook} />
        {data.review && (
          <RouterLink href="/review" className="block">
            <Stat
              label="Review"
              value={data.review.waiting}
              hint={`waiting for approval · ${data.review.scheduled} scheduled${data.review.nextAt ? `, next ${fmtDate(data.review.nextAt)}` : ""}`}
              icon={ClipboardCheck}
            />
          </RouterLink>
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <Panel
          title="Data model"
          subtitle="Rows, cache and options per model"
          actions={
            <Button size="sm" variant="secondary" href="/schema">
              Schema builder
            </Button>
          }
        >
          {data.models.length === 0 ? (
            <Empty icon={Database} title="No models yet">
              Create the first one in the <RouterLink href="/schema" className="text-accent">schema builder</RouterLink> or import existing tables via introspection.
            </Empty>
          ) : (
            <div className="flex flex-col divide-y divide-border">
              {data.models.map((m: any) => {
                const pm = data.cache.perModel?.[m.name];
                const total = pm ? pm.hits + pm.misses : 0;
                const rate = total ? pm.hits / total : 0;
                return (
                  <RouterLink key={m.name} href={`/content/${m.name}`} className="flex items-center gap-4 py-3 hover:opacity-90">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 font-medium text-foreground">
                        {m.name}
                        {m.introspected && <Badge size="sm">introspected</Badge>}
                        {m.softDelete && <Badge size="sm">soft delete</Badge>}
                      </div>
                      <div className="text-xs text-foreground-muted">{m.rows.toLocaleString("en-US")} records</div>
                    </div>
                    <div className="w-40">
                      {m.cache.enabled ? (
                        <>
                          <div className="mb-1 flex justify-between text-[11px] text-foreground-muted">
                            <span>cache {m.cache.ttl}s</span>
                            <span>{Math.round(rate * 100)}%</span>
                          </div>
                          <div className="h-1.5 overflow-hidden rounded-full bg-white/10">
                            <div className="h-full rounded-full bg-accent shadow-[0_0_10px_rgb(139_140_248/0.7)]" style={{ width: `${rate * 100}%` }} />
                          </div>
                        </>
                      ) : (
                        <span className="text-xs text-foreground-muted">cache off</span>
                      )}
                    </div>
                  </RouterLink>
                );
              })}
            </div>
          )}
        </Panel>

        <div className="flex flex-col gap-6">
          <Panel title="Recent activity" subtitle="Revision history">
            {data.recent.length === 0 ? (
              <div className="text-sm text-foreground-muted">No changes yet.</div>
            ) : (
              <ul className="flex flex-col gap-2.5">
                {data.recent.map((r: any) => (
                  <li key={r.id} className="flex items-center gap-3 text-sm">
                    <Activity className="h-3.5 w-3.5 shrink-0 text-accent" />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      <span className="text-foreground-muted">{r.action}</span> {r.model} #{r.record_id}
                    </span>
                    <span className="shrink-0 text-xs text-foreground-muted">{fmtDate(r.created_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel
            title="Cache"
            subtitle={`${data.cache.sets} writes · ${data.cache.invalidations} invalidations`}
            actions={
              <Button size="sm" variant="ghost" icon={<Gauge className="h-4 w-4" />} onClick={async () => (await act(() => api.post("/system/cache/clear"), "Cache cleared")) && reload()}>
                Clear
              </Button>
            }
          >
            <div className="text-sm text-foreground-muted">
              Keys = SHA-256 of the normalized payload (sorted keys) + identity. Tag-based invalidation per model, including relations loaded with <code className="text-foreground">include</code>.
            </div>
          </Panel>
          <Panel title="Extensions" subtitle="Lifecycle hooks loaded from extensions/hooks">
            {data.hooks.length === 0 ? (
              <div className="text-sm text-foreground-muted">No hooks.</div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {data.hooks.map((h: any, i: number) => (
                  <Badge key={i} size="sm" icon={<Plug className="h-3 w-3" />}>
                    {h.model}.{h.hook}
                  </Badge>
                ))}
              </div>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
