import { useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Checkbox, Input, Select, Switch } from "@dem-ui/core/base";
import { DataTable, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { Copy, RefreshCw, Send, Trash2, Webhook } from "lucide-react";
import { useSchema } from "../App";
import { api } from "../lib/api";
import { Code, Empty, fmtDate, Panel, StatusBadge, useAction, useAsync, useToast } from "../lib/ui";

const EVENTS = ["create", "update", "delete", "publish", "unpublish"];
/** Same rule as the server: a webhook on "update" that never chose publish/unpublish also gets them. */
const effective = (events: string[]) =>
  events.includes("update") && !events.includes("publish") && !events.includes("unpublish") ? [...events, "publish", "unpublish"] : events;

export function WebhooksPage() {
  const { data: hooks, reload } = useAsync(() => api.get<any[]>("/system/webhooks"), []);
  const { models } = useSchema();
  const [selected, setSelected] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ name: "", url: "", model: "", events: EVENTS });
  const [detail, setDetail] = useState<any>(null);
  const act = useAction();
  const toast = useToast();
  const deliveries = useAsync(() => api.post<any[]>("/system/deliveries", { webhookId: selected ?? undefined, limit: 100 }), [selected]);
  const current = hooks?.find((h) => h.id === selected);

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Webhooks" subtitle="Async queue with exponential retry · HMAC-SHA256 signature · inspectable delivery log" buttonLabel="New webhook" onButtonClick={() => setOpen(true)} />
      {hooks && hooks.length === 0 ? (
        <Empty icon={Webhook} title="No webhooks">
          Receive a signed POST on every create, update or delete.
        </Empty>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {(hooks ?? []).map((h) => (
            <button key={h.id} onClick={() => setSelected(selected === h.id ? null : h.id)} className={`rounded-card border p-4 text-left transition-colors ${selected === h.id ? "border-accent/60 bg-accent/10" : "border-border bg-white/[0.03] hover:border-border-strong"}`}>
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">{h.name}</span>
                <Badge size="sm" variant={h.enabled ? "success" : "neutral"} ping={h.enabled}>
                  {h.enabled ? "active" : "off"}
                </Badge>
              </div>
              <div className="mt-1 truncate text-xs text-foreground-muted">{h.url}</div>
              <div className="mt-3 flex flex-wrap gap-1">
                <Badge size="sm" variant="primary">{h.model}</Badge>
                {effective(h.events).map((e: string) => (
                  <Badge key={e} size="sm">{e}</Badge>
                ))}
              </div>
              <div className="mt-3 text-xs text-foreground-muted">
                {h.total} deliveries · {h.failed} failed
              </div>
            </button>
          ))}
        </div>
      )}

      {current && (
        <Panel
          title={`Configuration · ${current.name}`}
          actions={
            <div className="flex gap-2">
              <Button size="sm" variant="secondary" icon={<Send className="h-4 w-4" />} onClick={async () => (await act(() => api.post(`/system/webhooks/${current.id}/test`), "Test event queued")) && setTimeout(deliveries.reload, 1500)}>
                Test
              </Button>
              <Button size="sm" variant="ghost" icon={<Trash2 className="h-4 w-4" />} onClick={async () => (await act(() => api.del(`/system/webhooks/${current.id}`), "Webhook deleted")) && (setSelected(null), reload())}>
                Delete
              </Button>
            </div>
          }
        >
          <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <div className="flex flex-col gap-3">
              <Switch checked={current.enabled} onChange={async (v) => (await act(() => api.patch(`/system/webhooks/${current.id}`, { enabled: v }))) && reload()} label="Enabled" />
              <div className="flex flex-wrap gap-4">
                {EVENTS.map((e) => (
                  <Checkbox key={e} label={e} checked={effective(current.events).includes(e)} onChange={async (v) => {
                    const now = effective(current.events);
                    const events = v ? [...now, e] : now.filter((x: string) => x !== e);
                    (await act(() => api.patch(`/system/webhooks/${current.id}`, { events }))) && reload();
                  }} />
                ))}
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium text-foreground">Signing secret</span>
              <div className="flex items-center gap-2">
                <Code className="min-w-0 flex-1 text-xs">{current.secret}</Code>
                <Button size="icon" variant="secondary" aria-label="Copy" icon={<Copy className="h-4 w-4" />} onClick={() => (navigator.clipboard.writeText(current.secret), toast("ok", "Copied"))} />
                <Button size="icon" variant="secondary" aria-label="Rotate" icon={<RefreshCw className="h-4 w-4" />} onClick={async () => (await act(() => api.patch(`/system/webhooks/${current.id}`, { rotateSecret: true }), "Secret rotated")) && reload()} />
              </div>
              <span className="text-xs text-foreground-muted">
                Verify: <code>X-Stingray-Signature = sha256=HMAC(secret, timestamp + "." + body)</code>
              </span>
            </div>
          </div>
        </Panel>
      )}

      <Panel
        title="Delivery log"
        subtitle={current ? `${current.name} only` : "All webhooks"}
        actions={
          <Button size="sm" variant="ghost" icon={<RefreshCw className="h-4 w-4" />} onClick={deliveries.reload}>
            Refresh
          </Button>
        }
      >
        <DataTable
          data={deliveries.data ?? []}
          keyExtractor={(d: any) => String(d.id)}
          density="compact"
          onRowClick={setDetail}
          emptyState={<div className="py-8 text-center text-sm text-foreground-muted">No deliveries.</div>}
          columns={[
            { key: "id", header: "#", className: "w-12 text-foreground-muted" },
            { key: "webhook_name", header: "Webhook" },
            { key: "event", header: "Event", render: (d: any) => `${d.model}.${d.event}` },
            { key: "status", header: "Status", render: (d: any) => <StatusBadge status={d.status} /> },
            { key: "response_status", header: "HTTP", render: (d: any) => d.response_status ?? "—" },
            { key: "duration_ms", header: "Time", render: (d: any) => (d.duration_ms != null ? `${d.duration_ms} ms` : "—") },
            { key: "attempts", header: "Attempts" },
            { key: "updated_at", header: "Updated", render: (d: any) => fmtDate(d.updated_at) },
          ]}
          rowActions={(d: any) => (
            <Button size="xs" variant="ghost" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={async (e) => {
              e.stopPropagation();
              (await act(() => api.post(`/system/deliveries/${d.id}/redeliver`), "Redelivery queued")) && setTimeout(deliveries.reload, 1500);
            }}>
              Redeliver
            </Button>
          )}
        />
      </Panel>

      <Modal isOpen={!!detail} onClose={() => setDetail(null)} size="4xl">
        <ModalHeader>Delivery #{detail?.id}</ModalHeader>
        <ModalBody>
          {detail && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap gap-2 text-sm">
                <StatusBadge status={detail.status} />
                <Badge size="sm">HTTP {detail.response_status ?? "—"}</Badge>
                <Badge size="sm">{detail.duration_ms ?? "—"} ms</Badge>
                <Badge size="sm">{detail.attempts} attempts</Badge>
                {detail.error && <Badge size="sm" variant="danger">{detail.error}</Badge>}
              </div>
              <div className="text-xs text-foreground-muted">POST {detail.url}</div>
              <div>
                <div className="mb-1 text-sm font-medium text-foreground">Sent payload</div>
                <Code className="max-h-80">{JSON.stringify(detail.payload, null, 2)}</Code>
              </div>
              <div>
                <div className="mb-1 text-sm font-medium text-foreground">Response</div>
                <Code className="max-h-48">{detail.response_body || "—"}</Code>
              </div>
            </div>
          )}
        </ModalBody>
      </Modal>

      <Modal isOpen={open} onClose={() => setOpen(false)} size="lg">
        <ModalHeader>New webhook</ModalHeader>
        <ModalBody>
          <div className="flex flex-col gap-4">
            <Input label="Name" value={form.name} onChange={(v) => setForm({ ...form, name: v })} />
            <Input label="URL" value={form.url} placeholder="https://example.com/hooks/stingray" onChange={(v) => setForm({ ...form, url: v })} />
            <Select label="Model" value={form.model} placeholder="Choose…" onChange={(v) => setForm({ ...form, model: v })} options={[{ value: "*", label: "* all models" }, ...models.map((m) => ({ value: m.name, label: m.name }))]} />
            <div className="flex gap-4">
              {EVENTS.map((e) => (
                <Checkbox key={e} label={e} checked={form.events.includes(e)} onChange={(v) => setForm({ ...form, events: v ? [...form.events, e] : form.events.filter((x) => x !== e) })} />
              ))}
            </div>
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button disabled={!form.name || !form.url || !form.model} onClick={async () => {
            if (await act(() => api.post("/system/webhooks", form), "Webhook created")) {
              setOpen(false);
              setForm({ name: "", url: "", model: "", events: EVENTS });
              reload();
            }
          }}>
            Create
          </Button>
        </ModalFooter>
      </Modal>
    </div>
  );
}
