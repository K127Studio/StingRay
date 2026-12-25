import { useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Card, Checkbox, Code, Heading, Input, List, ListItem, Paragraph, Section, Select, Switch, Text, Textarea } from "@dem-ui/core/base";
import { DataTable, DeleteButton, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { ArrowDown, ArrowUp, History, Play, Plus, Trash2, Workflow } from "lucide-react";
import { useSchema } from "../App";
import { Editable, useAccess } from "../lib/access";
import { api } from "../lib/api";
import { Empty, fmtDate, JsonField, Loading, useAction, useAsync, useToast } from "../lib/ui";

type Trigger = { type: "event"; model: string; events: string[] } | { type: "schedule"; everyMinutes: number } | { type: "manual" };
type Action =
  | { type: "email"; to: string; subject: string; body: string }
  | { type: "webhook"; url: string; method?: string; body?: string }
  | { type: "update"; data: Record<string, unknown> }
  | { type: "create"; model: string; data: Record<string, unknown> }
  | { type: "publish" }
  | { type: "log"; message: string };
interface Automation {
  id?: number;
  name: string;
  enabled: boolean;
  trigger: Trigger;
  conditions: Record<string, unknown> | null;
  actions: Action[];
  last_run_at?: string | null;
}

const EVENTS = ["create", "update", "delete", "publish", "unpublish"];
const ACTION_TYPES = [
  { value: "email", label: "Send an email" },
  { value: "webhook", label: "Call a webhook" },
  { value: "update", label: "Update the record" },
  { value: "create", label: "Create a record" },
  { value: "publish", label: "Publish the record" },
  { value: "log", label: "Write to the run log" },
];
const blank = (): Automation => ({ name: "", enabled: true, trigger: { type: "event", model: "", events: ["create"] }, conditions: null, actions: [{ type: "log", message: "{{event}} on {{model}} #{{id}}" }] });

function describe(t: Trigger) {
  if (t.type === "event") return `${t.events.join(", ")} on ${t.model === "*" ? "any model" : t.model}`;
  if (t.type === "schedule") return t.everyMinutes % 1440 === 0 ? `every ${t.everyMinutes / 1440} day(s)` : t.everyMinutes % 60 === 0 ? `every ${t.everyMinutes / 60} hour(s)` : `every ${t.everyMinutes} min`;
  return "run by hand";
}

export function AutomationsPage() {
  const { data, reload } = useAsync(() => api.get<Automation[]>("/system/automations"), []);
  const [editing, setEditing] = useState<Automation | null>(null);
  const [runsOf, setRunsOf] = useState<Automation | null>(null);
  const act = useAction();
  const edit = useAccess().canEdit("automations");
  const toast = useToast();
  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Automations" subtitle="When something happens, do something: emails, webhooks and record changes, no code">
        {edit && (
          <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing(blank())}>
            New automation
          </Button>
        )}
      </TabHeading>
      {data && data.length === 0 ? (
        <Empty icon={Workflow} title="No automations yet">
          For example: when a post is published, email the team; every hour, call a webhook; when an order is created, set its status.
        </Empty>
      ) : (
        <DataTable
          data={data ?? []}
          isLoading={!data}
          density="compact"
          keyExtractor={(a: Automation) => String(a.id)}
          onRowClick={(a: Automation) => setEditing(structuredClone(a))}
          columns={[
            { key: "name", header: "Name", render: (a: Automation) => <Text weight="medium" className="text-foreground">{a.name}</Text> },
            { key: "trigger", header: "When", render: (a: Automation) => <Text isMuted>{describe(a.trigger)}</Text> },
            { key: "actions", header: "Then", render: (a: Automation) => <Text isMuted>{a.actions.map((x) => x.type).join(" → ")}</Text> },
            { key: "last_run_at", header: "Last run", render: (a: Automation) => <Text isMuted>{a.last_run_at ? fmtDate(a.last_run_at) : "never"}</Text> },
            {
              key: "enabled",
              header: "On",
              render: (a: Automation) => (
                <Text onClick={(e) => e.stopPropagation()} inert={!edit}>
                  <Switch size="sm" aria-label={`${a.name} on`} checked={a.enabled} onChange={async (v) => (await act(() => api.put(`/system/automations/${a.id}`, { ...a, enabled: v }))) && reload()} />
                </Text>
              ),
            },
          ]}
          rowActions={(a: Automation) => (
            <Box className="flex gap-1">
              <Button size="xs" variant="ghost" icon={<History className="h-3.5 w-3.5" />} onClick={() => setRunsOf(a)}>
                Runs
              </Button>
              {edit && <DeleteButton
                title={`Delete "${a.name}"?`}
                question="The automation and its run history are removed."
                buttonProps={{ size: "xs", "aria-label": `Delete ${a.name}`, icon: <Trash2 className="h-3.5 w-3.5" /> }}
                onDelete={() => api.del(`/system/automations/${a.id}`)}
                onDeleted={() => (toast("ok", "Automation deleted"), reload())}
              />}
            </Box>
          )}
        />
      )}
      {editing && <AutomationEditor initial={editing} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), reload())} />}
      {runsOf && <RunsModal automation={runsOf} onClose={() => (setRunsOf(null), reload())} />}
    </Box>
  );
}

function AutomationEditor({ initial, onClose, onSaved }: { initial: Automation; onClose: () => void; onSaved: () => void }) {
  const { models } = useSchema();
  const [a, setA] = useState<Automation>(initial);
  const [bad, setBad] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const t = a.trigger;
  const onRecord = t.type === "event";
  const setAction = (i: number, next: Action) => setA((x) => ({ ...x, actions: x.actions.map((y, j) => (j === i ? next : y)) }));
  const move = (i: number, d: -1 | 1) =>
    setA((x) => {
      const list = [...x.actions];
      const j = i + d;
      if (j < 0 || j >= list.length) return x;
      [list[i], list[j]] = [list[j], list[i]];
      return { ...x, actions: list };
    });
  const modelOptions = models.map((m) => ({ value: m.name, label: m.name }));
  const invalid = Object.values(bad).some(Boolean);

  const save = async () => {
    setBusy(true);
    const ok = await act(() => (a.id ? api.put(`/system/automations/${a.id}`, a) : api.post("/system/automations", a)), a.id ? "Automation saved" : "Automation created");
    setBusy(false);
    if (ok) onSaved();
  };

  return (
    <Modal isOpen onClose={onClose} size="4xl">
      <ModalHeader>{a.id ? a.name : "New automation"}</ModalHeader>
      <ModalBody>
        <Box className="flex flex-col gap-6">
          <Box className="grid items-end gap-4 md:grid-cols-[minmax(0,1fr)_auto]">
            <Input label="Name" value={a.name} onChange={(v) => setA({ ...a, name: v })} placeholder="Email the team when a post is published" autoFocus={!a.id} />
            <Switch checked={a.enabled} onChange={(v) => setA({ ...a, enabled: v })} label="On" />
          </Box>

          <Section className="flex flex-col gap-3">
            <Heading level={3} size="sm">When</Heading>
            <Box className="grid gap-4 md:grid-cols-3">
              <Select
                label="Trigger"
                value={t.type}
                onChange={(v) =>
                  setA({
                    ...a,
                    trigger: v === "event" ? { type: "event", model: models[0]?.name ?? "", events: ["create"] } : v === "schedule" ? { type: "schedule", everyMinutes: 60 } : { type: "manual" },
                  })
                }
                options={[
                  { value: "event", label: "A record changes" },
                  { value: "schedule", label: "On a schedule" },
                  { value: "manual", label: "Only when run by hand" },
                ]}
              />
              {t.type === "event" && <Select label="Model" value={t.model} onChange={(v) => setA({ ...a, trigger: { ...t, model: v } })} options={[{ value: "*", label: "Any model" }, ...modelOptions]} placeholder="Choose…" />}
              {t.type === "schedule" && <Input label="Every (minutes)" type="number" min={1} value={String(t.everyMinutes)} onChange={(v) => setA({ ...a, trigger: { ...t, everyMinutes: Number(v) } })} description="Checked every 30 seconds" />}
            </Box>
            {t.type === "event" && (
              <Box className="flex flex-wrap gap-x-5 gap-y-2">
                {EVENTS.map((e) => (
                  <Checkbox key={e} label={e} checked={t.events.includes(e)} onChange={(v) => setA({ ...a, trigger: { ...t, events: v ? [...t.events, e] : t.events.filter((x) => x !== e) } })} />
                ))}
              </Box>
            )}
            {t.type === "event" && (
              <JsonField
                label="Only if (optional filter on the record)"
                value={a.conditions}
                rows={3}
                placeholder={'{ "status": "published", "price": { "_gt": 100 }, "_changed": ["status"] }'}
                onChange={(v, ok) => (setBad((b) => ({ ...b, conditions: !ok })), ok && setA((x) => ({ ...x, conditions: v })))}
              />
            )}
          </Section>

          <Section className="flex flex-col gap-3">
            <Box className="flex items-center justify-between">
              <Heading level={3} size="sm">Then</Heading>
              <Button size="xs" variant="secondary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setA({ ...a, actions: [...a.actions, { type: "log", message: "" }] })}>
                Action
              </Button>
            </Box>
            {a.actions.map((x, i) => (
              <Card key={i} variant="inset" className="p-3">
                <Box className="grid items-end gap-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
                  <Text size="sm" isMuted className="pb-2 tabular-nums">{i + 1}.</Text>
                  <Select
                    size="sm"
                    label="Action"
                    value={x.type}
                    onChange={(v) =>
                      setAction(
                        i,
                        v === "email"
                          ? { type: "email", to: "", subject: "", body: "" }
                          : v === "webhook"
                            ? { type: "webhook", url: "", method: "POST" }
                            : v === "update"
                              ? { type: "update", data: {} }
                              : v === "create"
                                ? { type: "create", model: models[0]?.name ?? "", data: {} }
                                : v === "publish"
                                  ? { type: "publish" }
                                  : { type: "log", message: "" },
                      )
                    }
                    options={ACTION_TYPES.filter((o) => onRecord || !["update", "publish"].includes(o.value))}
                  />
                  <Box className="flex gap-1 pb-0.5">
                    <Button size="icon" variant="ghost" aria-label="Move up" disabled={i === 0} icon={<ArrowUp className="h-4 w-4" />} onClick={() => move(i, -1)} />
                    <Button size="icon" variant="ghost" aria-label="Move down" disabled={i === a.actions.length - 1} icon={<ArrowDown className="h-4 w-4" />} onClick={() => move(i, 1)} />
                    <Button size="icon" variant="ghost" aria-label="Remove action" icon={<Trash2 className="h-4 w-4" />} onClick={() => setA({ ...a, actions: a.actions.filter((_, j) => j !== i) })} />
                  </Box>
                </Box>
                <Box className="mt-3 grid gap-3 sm:pl-6">
                  {x.type === "email" && (
                    <>
                      <Box className="grid gap-3 md:grid-cols-2">
                        <Input size="sm" label="To" value={x.to} onChange={(v) => setAction(i, { ...x, to: v })} placeholder="team@example.com or {{record.email}}" />
                        <Input size="sm" label="Subject" value={x.subject} onChange={(v) => setAction(i, { ...x, subject: v })} placeholder="New post: {{record.title}}" />
                      </Box>
                      <Textarea rows={3} size="sm" label="Message" value={x.body} onChange={(v) => setAction(i, { ...x, body: v })} />
                    </>
                  )}
                  {x.type === "webhook" && (
                    <>
                      <Box className="grid gap-3 md:grid-cols-[120px_minmax(0,1fr)]">
                        <Select size="sm" label="Method" value={x.method ?? "POST"} onChange={(v) => setAction(i, { ...x, method: v })} options={["POST", "PUT", "PATCH", "GET"].map((m) => ({ value: m, label: m }))} />
                        <Input size="sm" label="URL" value={x.url} onChange={(v) => setAction(i, { ...x, url: v })} placeholder="https://hooks.example.com/…" />
                      </Box>
                      <Textarea rows={2} size="sm" label="Body (optional)" value={x.body ?? ""} onChange={(v) => setAction(i, { ...x, body: v || undefined })} placeholder="Empty: a JSON with event, model, id, record and previous" />
                    </>
                  )}
                  {x.type === "update" && <JsonField label="Set these fields on the record" value={x.data} rows={3} placeholder={'{ "status": "archived", "reviewed_at": "{{now}}" }'} onChange={(v, ok) => (setBad((b) => ({ ...b, [`a${i}`]: !ok })), ok && setAction(i, { ...x, data: v ?? {} }))} />}
                  {x.type === "create" && (
                    <>
                      <Select size="sm" label="Model" value={x.model} onChange={(v) => setAction(i, { ...x, model: v })} options={modelOptions} />
                      <JsonField label="Values" value={x.data} rows={3} placeholder={'{ "message": "{{record.title}} was {{event}}d" }'} onChange={(v, ok) => (setBad((b) => ({ ...b, [`a${i}`]: !ok })), ok && setAction(i, { ...x, data: v ?? {} }))} />
                    </>
                  )}
                  {x.type === "publish" && <Paragraph size="xs" isMuted>Publishes the record that triggered the automation (models with drafts).</Paragraph>}
                  {x.type === "log" && <Input size="sm" label="Message" value={x.message} onChange={(v) => setAction(i, { ...x, message: v })} />}
                </Box>
              </Card>
            ))}
            <Paragraph size="xs" isMuted className="leading-relaxed">
              Placeholders: <Code>{"{{record.field}}"}</Code> <Code>{"{{previous.field}}"}</Code> <Code>{"{{event}}"}</Code> <Code>{"{{model}}"}</Code> <Code>{"{{id}}"}</Code> <Code>{"{{now}}"}</Code>. Actions run in order; one that fails stops the rest.
              Changes an automation makes do not trigger it again.
            </Paragraph>
          </Section>
        </Box>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Editable section="automations">
          <Button onClick={save} isLoading={busy} disabled={!a.name.trim() || invalid || !a.actions.length}>
            Save
          </Button>
        </Editable>
      </ModalFooter>
    </Modal>
  );
}

function RunsModal({ automation, onClose }: { automation: Automation; onClose: () => void }) {
  const { data, reload } = useAsync(() => api.get<any[]>(`/system/automations/${automation.id}/runs`), []);
  const [model, setModel] = useState("");
  const [id, setId] = useState("");
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const { models } = useSchema();
  const onRecord = automation.trigger.type === "event";
  const run = async () => {
    setBusy(true);
    const r = await act(() => api.post(`/system/automations/${automation.id}/run`, model && id ? { model, id: isNaN(Number(id)) ? id : Number(id) } : {}));
    setBusy(false);
    if (r) act(async () => r, r.status === "success" ? "Run finished" : undefined);
    reload();
  };
  return (
    <Modal isOpen onClose={onClose} size="wide">
      <ModalHeader>Runs · {automation.name}</ModalHeader>
      <ModalBody>
        <Box className="flex flex-col gap-4">
          <Card variant="inset" className="grid items-end gap-3 p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            {onRecord ? (
              <>
                <Select size="sm" label="On record of" placeholder="— no record —" value={model} onChange={setModel} options={[{ value: "", label: "— no record —" }, ...models.map((m) => ({ value: m.name, label: m.name }))]} />
                <Input size="sm" label="Record id" value={id} onChange={setId} disabled={!model} />
              </>
            ) : (
              <Paragraph size="sm" isMuted className="sm:col-span-2">Run every action now, ignoring the schedule.</Paragraph>
            )}
            <Editable section="automations">
              <Button size="sm" icon={<Play className="h-4 w-4" />} isLoading={busy} onClick={run} disabled={!!model && !id}>
                Run now
              </Button>
            </Editable>
          </Card>
          {!data ? (
            <Loading />
          ) : data.length === 0 ? (
            <Paragraph size="sm" isMuted>No runs yet.</Paragraph>
          ) : (
            data.map((r) => (
              <Card as="article" key={r.id} variant="inset" className="px-3 py-2.5">
                <Box className="flex flex-wrap items-center gap-2 text-sm">
                  <Badge variant={r.status === "success" ? "success" : "danger"}>
                    {r.status}
                  </Badge>
                  <Text className="text-foreground">{fmtDate(r.created_at)}</Text>
                  <Text size="xs" isMuted>
                    {r.trigger.why}
                    {r.trigger.model ? ` · ${r.trigger.event} ${r.trigger.model} #${r.trigger.id}` : ""} · {r.duration_ms} ms
                  </Text>
                </Box>
                <List isOrdered className="mt-2 flex flex-col gap-1 text-xs">
                  {r.log.map((l: any, i: number) => (
                    <ListItem key={i} className={l.ok ? "text-foreground-muted" : "text-danger"}>
                      {i + 1}. <Text weight="medium">{l.action}</Text>: {l.message}
                    </ListItem>
                  ))}
                </List>
              </Card>
            ))
          )}
        </Box>
      </ModalBody>
      <ModalFooter>
        <Button onClick={onClose}>Close</Button>
      </ModalFooter>
    </Modal>
  );
}
