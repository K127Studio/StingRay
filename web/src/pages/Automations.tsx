import { useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Checkbox, Input, Select, Switch } from "@dem-ui/core/base";
import { ConfirmModal, DataTable, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { ArrowDown, ArrowUp, History, Play, Plus, Trash2, Workflow } from "lucide-react";
import { useSchema } from "../App";
import { api } from "../lib/api";
import { CodeArea, Empty, fmtDate, useAction, useAsync } from "../lib/ui";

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
  const [deleting, setDeleting] = useState<Automation | null>(null);
  const act = useAction();
  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Automations" subtitle="When something happens, do something: emails, webhooks and record changes, no code">
        <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing(blank())}>
          New automation
        </Button>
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
            { key: "name", header: "Name", render: (a: Automation) => <span className="font-medium text-foreground">{a.name}</span> },
            { key: "trigger", header: "When", render: (a: Automation) => <span className="text-foreground-muted">{describe(a.trigger)}</span> },
            { key: "actions", header: "Then", render: (a: Automation) => <span className="text-foreground-muted">{a.actions.map((x) => x.type).join(" → ")}</span> },
            { key: "last_run_at", header: "Last run", render: (a: Automation) => <span className="text-foreground-muted">{a.last_run_at ? fmtDate(a.last_run_at) : "never"}</span> },
            {
              key: "enabled",
              header: "On",
              render: (a: Automation) => (
                <span onClick={(e) => e.stopPropagation()}>
                  <Switch size="sm" aria-label={`${a.name} on`} checked={a.enabled} onChange={async (v) => (await act(() => api.put(`/system/automations/${a.id}`, { ...a, enabled: v }))) && reload()} />
                </span>
              ),
            },
          ]}
          rowActions={(a: Automation) => (
            <div className="flex gap-1">
              <Button size="xs" variant="ghost" icon={<History className="h-3.5 w-3.5" />} onClick={() => setRunsOf(a)}>
                Runs
              </Button>
              <Button size="xs" variant="ghost" aria-label={`Delete ${a.name}`} icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleting(a)} />
            </div>
          )}
        />
      )}
      {editing && <AutomationEditor initial={editing} onClose={() => setEditing(null)} onSaved={() => (setEditing(null), reload())} />}
      {runsOf && <RunsModal automation={runsOf} onClose={() => (setRunsOf(null), reload())} />}
      <ConfirmModal
        isOpen={!!deleting}
        onClose={() => setDeleting(null)}
        tone="danger"
        title={`Delete "${deleting?.name}"?`}
        question="The automation and its run history are removed."
        confirmLabel="Delete"
        onConfirm={async () => {
          await act(() => api.del(`/system/automations/${deleting!.id}`), "Automation deleted");
          setDeleting(null);
          reload();
        }}
      />
    </div>
  );
}

function JsonInput({ label, value, onChange, placeholder, rows = 4 }: { label: string; value: unknown; onChange: (v: any, ok: boolean) => void; placeholder?: string; rows?: number }) {
  const [text, setText] = useState(() => (value === null || value === undefined ? "" : JSON.stringify(value, null, 2)));
  const [err, setErr] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <CodeArea
        value={text}
        rows={rows}
        placeholder={placeholder}
        onChange={(t) => {
          setText(t);
          if (!t.trim()) return (setErr(false), onChange(null, true));
          try {
            onChange(JSON.parse(t), true);
            setErr(false);
          } catch {
            setErr(true);
            onChange(null, false);
          }
        }}
      />
      {err && <span className="text-xs text-danger">Invalid JSON</span>}
    </div>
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
        <div className="flex flex-col gap-6">
          <div className="grid items-end gap-4 md:grid-cols-[minmax(0,1fr)_auto]">
            <Input label="Name" value={a.name} onChange={(v) => setA({ ...a, name: v })} placeholder="Email the team when a post is published" autoFocus={!a.id} />
            <Switch checked={a.enabled} onChange={(v) => setA({ ...a, enabled: v })} label="On" />
          </div>

          <section className="flex flex-col gap-3">
            <div className="text-sm font-semibold text-foreground">When</div>
            <div className="grid gap-4 md:grid-cols-3">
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
            </div>
            {t.type === "event" && (
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {EVENTS.map((e) => (
                  <Checkbox key={e} label={e} checked={t.events.includes(e)} onChange={(v) => setA({ ...a, trigger: { ...t, events: v ? [...t.events, e] : t.events.filter((x) => x !== e) } })} />
                ))}
              </div>
            )}
            {t.type === "event" && (
              <JsonInput
                label="Only if (optional filter on the record)"
                value={a.conditions}
                rows={3}
                placeholder={'{ "status": "published", "price": { "_gt": 100 }, "_changed": ["status"] }'}
                onChange={(v, ok) => (setBad((b) => ({ ...b, conditions: !ok })), ok && setA((x) => ({ ...x, conditions: v })))}
              />
            )}
          </section>

          <section className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <div className="text-sm font-semibold text-foreground">Then</div>
              <Button size="xs" variant="secondary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setA({ ...a, actions: [...a.actions, { type: "log", message: "" }] })}>
                Action
              </Button>
            </div>
            {a.actions.map((x, i) => (
              <div key={i} className="rounded-control border border-border bg-white/[0.02] p-3">
                <div className="grid items-end gap-3 sm:grid-cols-[auto_minmax(0,1fr)_auto]">
                  <span className="pb-2 text-sm text-foreground-muted tabular-nums">{i + 1}.</span>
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
                  <div className="flex gap-1 pb-0.5">
                    <Button size="icon" variant="ghost" aria-label="Move up" disabled={i === 0} icon={<ArrowUp className="h-4 w-4" />} onClick={() => move(i, -1)} />
                    <Button size="icon" variant="ghost" aria-label="Move down" disabled={i === a.actions.length - 1} icon={<ArrowDown className="h-4 w-4" />} onClick={() => move(i, 1)} />
                    <Button size="icon" variant="ghost" aria-label="Remove action" icon={<Trash2 className="h-4 w-4" />} onClick={() => setA({ ...a, actions: a.actions.filter((_, j) => j !== i) })} />
                  </div>
                </div>
                <div className="mt-3 grid gap-3 sm:pl-6">
                  {x.type === "email" && (
                    <>
                      <div className="grid gap-3 md:grid-cols-2">
                        <Input size="sm" label="To" value={x.to} onChange={(v) => setAction(i, { ...x, to: v })} placeholder="team@example.com or {{record.email}}" />
                        <Input size="sm" label="Subject" value={x.subject} onChange={(v) => setAction(i, { ...x, subject: v })} placeholder="New post: {{record.title}}" />
                      </div>
                      <Input as="textarea" rows={3} size="sm" label="Message" value={x.body} onChange={(v) => setAction(i, { ...x, body: v })} />
                    </>
                  )}
                  {x.type === "webhook" && (
                    <>
                      <div className="grid gap-3 md:grid-cols-[120px_minmax(0,1fr)]">
                        <Select size="sm" label="Method" value={x.method ?? "POST"} onChange={(v) => setAction(i, { ...x, method: v })} options={["POST", "PUT", "PATCH", "GET"].map((m) => ({ value: m, label: m }))} />
                        <Input size="sm" label="URL" value={x.url} onChange={(v) => setAction(i, { ...x, url: v })} placeholder="https://hooks.example.com/…" />
                      </div>
                      <Input as="textarea" rows={2} size="sm" label="Body (optional)" value={x.body ?? ""} onChange={(v) => setAction(i, { ...x, body: v || undefined })} placeholder="Empty: a JSON with event, model, id, record and previous" />
                    </>
                  )}
                  {x.type === "update" && <JsonInput label="Set these fields on the record" value={x.data} rows={3} placeholder={'{ "status": "archived", "reviewed_at": "{{now}}" }'} onChange={(v, ok) => (setBad((b) => ({ ...b, [`a${i}`]: !ok })), ok && setAction(i, { ...x, data: v ?? {} }))} />}
                  {x.type === "create" && (
                    <>
                      <Select size="sm" label="Model" value={x.model} onChange={(v) => setAction(i, { ...x, model: v })} options={modelOptions} />
                      <JsonInput label="Values" value={x.data} rows={3} placeholder={'{ "message": "{{record.title}} was {{event}}d" }'} onChange={(v, ok) => (setBad((b) => ({ ...b, [`a${i}`]: !ok })), ok && setAction(i, { ...x, data: v ?? {} }))} />
                    </>
                  )}
                  {x.type === "publish" && <div className="text-xs text-foreground-muted">Publishes the record that triggered the automation (models with drafts).</div>}
                  {x.type === "log" && <Input size="sm" label="Message" value={x.message} onChange={(v) => setAction(i, { ...x, message: v })} />}
                </div>
              </div>
            ))}
            <div className="text-xs leading-relaxed text-foreground-muted">
              Placeholders: <code>{"{{record.field}}"}</code> <code>{"{{previous.field}}"}</code> <code>{"{{event}}"}</code> <code>{"{{model}}"}</code> <code>{"{{id}}"}</code> <code>{"{{now}}"}</code>. Actions run in order; one that fails stops the rest.
              Changes an automation makes do not trigger it again.
            </div>
          </section>
        </div>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={save} isLoading={busy} disabled={!a.name.trim() || invalid || !a.actions.length}>
          Save
        </Button>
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
    <Modal isOpen onClose={onClose} size="3xl">
      <ModalHeader>Runs · {automation.name}</ModalHeader>
      <ModalBody>
        <div className="flex flex-col gap-4">
          <div className="grid items-end gap-3 rounded-control border border-border bg-white/[0.02] p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            {onRecord ? (
              <>
                <Select size="sm" label="On record of" placeholder="— no record —" value={model} onChange={setModel} options={[{ value: "", label: "— no record —" }, ...models.map((m) => ({ value: m.name, label: m.name }))]} />
                <Input size="sm" label="Record id" value={id} onChange={setId} disabled={!model} />
              </>
            ) : (
              <div className="text-sm text-foreground-muted sm:col-span-2">Run every action now, ignoring the schedule.</div>
            )}
            <Button size="sm" icon={<Play className="h-4 w-4" />} isLoading={busy} onClick={run} disabled={!!model && !id}>
              Run now
            </Button>
          </div>
          {!data ? (
            <div className="text-foreground-muted">Loading…</div>
          ) : data.length === 0 ? (
            <div className="text-sm text-foreground-muted">No runs yet.</div>
          ) : (
            data.map((r) => (
              <div key={r.id} className="rounded-control border border-border bg-white/[0.02] px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <Badge size="sm" variant={r.status === "success" ? "success" : "danger"}>
                    {r.status}
                  </Badge>
                  <span className="text-foreground">{fmtDate(r.created_at)}</span>
                  <span className="text-xs text-foreground-muted">
                    {r.trigger.why}
                    {r.trigger.model ? ` · ${r.trigger.event} ${r.trigger.model} #${r.trigger.id}` : ""} · {r.duration_ms} ms
                  </span>
                </div>
                <ol className="mt-2 flex flex-col gap-1 text-xs">
                  {r.log.map((l: any, i: number) => (
                    <li key={i} className={l.ok ? "text-foreground-muted" : "text-danger"}>
                      {i + 1}. <span className="font-medium">{l.action}</span>: {l.message}
                    </li>
                  ))}
                </ol>
              </div>
            ))
          )}
        </div>
      </ModalBody>
      <ModalFooter>
        <Button onClick={onClose}>Close</Button>
      </ModalFooter>
    </Modal>
  );
}
