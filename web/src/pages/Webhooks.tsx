import { useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Checkbox, Code, Fieldset, Heading, Input, Paragraph, Select, Switch, Text } from "@dem-ui/core/base";
import { DataTable, DeleteButton, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { RefreshCw, Send, Webhook } from "lucide-react";
import { useSchema } from "../App";
import { useAccess } from "../lib/access";
import { api } from "../lib/api";
import { ConditionsField, Copyable, Empty, fmtDate, Panel, StatusBadge, useAction, useAsync, useToast } from "../lib/ui";

const CONTENTS = [
  { value: "record", label: "The whole record" },
  { value: "reference", label: "Only which record it is" },
];
const BLANK = { name: "", url: "", model: "", events: [] as string[], conditions: null as Record<string, unknown> | null, content: "record" };
const EVENTS = ["create", "update", "delete", "publish", "unpublish"];
/** Same rule as the server: a webhook on "update" that never chose publish/unpublish also gets them. */
const effective = (events: string[]) =>
  events.includes("update") && !events.includes("publish") && !events.includes("unpublish") ? [...events, "publish", "unpublish"] : events;

export function WebhooksPage() {
  const { data: hooks, reload } = useAsync(() => api.get<any[]>("/system/webhooks"), []);
  const { models } = useSchema();
  const [selected, setSelected] = useState<number | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ ...BLANK, events: EVENTS });
  const [bad, setBad] = useState(false);
  const [conditions, setConditions] = useState<{ value: any; ok: boolean } | null>(null);
  const [detail, setDetail] = useState<any>(null);
  const act = useAction();
  const edit = useAccess().canEdit("webhooks");
  const toast = useToast();
  const deliveries = useAsync(() => api.post<any[]>("/system/deliveries", { webhookId: selected ?? undefined, limit: 100 }), [selected]);
  const current = hooks?.find((h) => h.id === selected);

  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Webhooks" subtitle="Async queue, retried for three days · HMAC-SHA256 signature · inspectable delivery log" buttonLabel={edit ? "New webhook" : undefined} onButtonClick={() => setOpen(true)} />
      {hooks && hooks.length === 0 ? (
        <Empty icon={Webhook} title="No webhooks">
          Receive a signed POST on every create, update or delete.
        </Empty>
      ) : (
        <Box className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {(hooks ?? []).map((h) => (
            <Button key={h.id} variant="tile" size="tile" aria-pressed={selected === h.id} onClick={() => (setConditions(null), setSelected(selected === h.id ? null : h.id))}>
              <Box className="flex items-center justify-between">
                <Text size="md" weight="medium" className="text-foreground">{h.name}</Text>
                <Badge variant={h.enabled ? "success" : "neutral"} ping={h.enabled}>
                  {h.enabled ? "active" : "off"}
                </Badge>
              </Box>
              <Paragraph isTruncated size="xs" isMuted className="mt-1">{h.url}</Paragraph>
              <Box className="mt-3 flex flex-wrap gap-1">
                <Badge variant="primary">{h.model}</Badge>
                {effective(h.events).map((e: string) => (
                  <Badge key={e}>{e}</Badge>
                ))}
              </Box>
              <Paragraph size="xs" isMuted className="mt-3">
                {h.total} deliveries · {h.failed} failed
              </Paragraph>
            </Button>
          ))}
        </Box>
      )}

      {current && (
        <Panel
          title={`Configuration · ${current.name}`}
          actions={
            edit && <Box className="flex gap-2">
              <Button size="sm" variant="secondary" icon={<Send className="h-4 w-4" />} onClick={async () => (await act(() => api.post(`/system/webhooks/${current.id}/test`), "Test event queued")) && setTimeout(deliveries.reload, 1500)}>
                Test
              </Button>
              <DeleteButton
                question={`Delete the webhook "${current.name}"?`}
                detail="Its delivery log goes with it."
                buttonProps={{ size: "sm" }}
                onDelete={() => api.del(`/system/webhooks/${current.id}`)}
                onDeleted={() => (toast("ok", "Webhook deleted"), setSelected(null), reload())}
              >
                Delete
              </DeleteButton>
            </Box>
          }
        >
          <Box className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
            <Box className="flex flex-col gap-3" inert={!edit}>
              <Switch checked={current.enabled} onChange={async (v) => (await act(() => api.patch(`/system/webhooks/${current.id}`, { enabled: v }))) && reload()} label="Enabled" />
              <Box className="flex flex-wrap gap-4">
                {EVENTS.map((e) => (
                  <Checkbox key={e} label={e} checked={effective(current.events).includes(e)} onChange={async (v) => {
                    const now = effective(current.events);
                    const events = v ? [...now, e] : now.filter((x: string) => x !== e);
                    (await act(() => api.patch(`/system/webhooks/${current.id}`, { events }))) && reload();
                  }} />
                ))}
              </Box>
              <Select label="Send" value={current.content} options={CONTENTS} onChange={async (v) => (await act(() => api.patch(`/system/webhooks/${current.id}`, { content: v }))) && reload()} />
              <ConditionsField key={current.id} value={current.conditions} onChange={(value, ok) => setConditions({ value, ok })} />
              {conditions && (
                <Button size="sm" variant="secondary" className="self-start" disabled={!conditions.ok} onClick={async () => (await act(() => api.patch(`/system/webhooks/${current.id}`, { conditions: conditions.value }), "Conditions saved")) && (setConditions(null), reload())}>
                  Save conditions
                </Button>
              )}
            </Box>
            {edit && <Fieldset legend="Signing secret" className="flex flex-col gap-2">
              <Box className="flex items-center gap-2">
                <Box className="min-w-0 flex-1">
                  <Copyable value={current.secret} iconOnly />
                </Box>
                <Button size="icon" variant="secondary" aria-label="Rotate" icon={<RefreshCw className="h-4 w-4" />} onClick={async () => (await act(() => api.patch(`/system/webhooks/${current.id}`, { rotateSecret: true }), "Secret rotated")) && reload()} />
              </Box>
              <Text size="xs" isMuted>
                Verify: <Code>X-Stingray-Signature = sha256=HMAC(secret, timestamp + "." + body)</Code>
              </Text>
            </Fieldset>}
          </Box>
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
          emptyState="No deliveries."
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
          rowActions={!edit ? undefined : (d: any) => (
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
            <Box className="flex flex-col gap-4">
              <Box className="flex flex-wrap gap-2 text-sm">
                <StatusBadge status={detail.status} />
                <Badge>HTTP {detail.response_status ?? "—"}</Badge>
                <Badge>{detail.duration_ms ?? "—"} ms</Badge>
                <Badge>{detail.attempts} attempts</Badge>
                {detail.error && <Badge variant="danger">{detail.error}</Badge>}
              </Box>
              <Paragraph size="xs" isMuted>POST {detail.url}</Paragraph>
              <Box>
                <Heading level={3} size="sm" weight="medium" className="mb-1">Sent payload</Heading>
                <Code isBlock className="max-h-80">{detail.payload ? JSON.stringify(detail.payload, null, 2) : "Hidden: your role has no access to all content"}</Code>
              </Box>
              <Box>
                <Heading level={3} size="sm" weight="medium" className="mb-1">Response</Heading>
                <Code isBlock className="max-h-48">{detail.response_body || "—"}</Code>
              </Box>
            </Box>
          )}
        </ModalBody>
      </Modal>

      <Modal isOpen={open} onClose={() => setOpen(false)} size="lg">
        <ModalHeader>New webhook</ModalHeader>
        <ModalBody>
          <Box className="flex flex-col gap-4">
            <Input label="Name" value={form.name} onChange={(v) => setForm({ ...form, name: v })} />
            <Input label="URL" value={form.url} placeholder="https://example.com/hooks/stingray" onChange={(v) => setForm({ ...form, url: v })} />
            <Select label="Model" value={form.model} placeholder="Choose…" onChange={(v) => setForm({ ...form, model: v })} options={[{ value: "*", label: "* all models" }, ...models.map((m) => ({ value: m.name, label: m.name }))]} />
            <Box className="flex gap-4">
              {EVENTS.map((e) => (
                <Checkbox key={e} label={e} checked={form.events.includes(e)} onChange={(v) => setForm({ ...form, events: v ? [...form.events, e] : form.events.filter((x) => x !== e) })} />
              ))}
            </Box>
            <Select label="Send" value={form.content} options={CONTENTS} onChange={(v) => setForm({ ...form, content: v })} />
            <ConditionsField value={form.conditions} onChange={(v, ok) => (setBad(!ok), ok && setForm((f) => ({ ...f, conditions: v })))} />
          </Box>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button disabled={!form.name || !form.url || !form.model || bad} onClick={async () => {
            if (await act(() => api.post("/system/webhooks", form), "Webhook created")) {
              setOpen(false);
              setForm({ ...BLANK, events: EVENTS });
              reload();
            }
          }}>
            Create
          </Button>
        </ModalFooter>
      </Modal>
    </Box>
  );
}
