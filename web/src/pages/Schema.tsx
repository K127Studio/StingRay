import { useEffect, useMemo, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Checkbox, Input, Select, Switch } from "@dem-ui/core/base";
import { ConfirmModal, Modal, ModalBody, ModalFooter, ModalHeader, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { ArrowDownToLine, Boxes, Database, GripVertical, Layers, Link2, Plus, Puzzle, Save, SlidersHorizontal, Trash2 } from "lucide-react";
import { useSchema } from "../App";
import { api, type ComponentDef, type FieldCondition, type FieldDef, type FieldValidation, type FieldType, type ModelDef, type ModelPagination, type RelationDef, type RelationType } from "../lib/api";
import { COUNT_OPTIONS, MODE_OPTIONS } from "./PaginationSettings";
import { navigate, RouterLink } from "../lib/router";
import { Empty, Panel, useAction, useAsync } from "../lib/ui";

const FIELD_TYPES: { value: FieldType; label: string }[] = [
  { value: "string", label: "Short text" },
  { value: "text", label: "Long text" },
  { value: "richtext", label: "Rich text" },
  { value: "integer", label: "Integer" },
  { value: "float", label: "Decimal" },
  { value: "boolean", label: "Boolean" },
  { value: "datetime", label: "Date & time" },
  { value: "date", label: "Date" },
  { value: "enum", label: "Enum" },
  { value: "json", label: "Structured JSON" },
  { value: "uuid", label: "UUID" },
  { value: "media", label: "Media (file)" },
  { value: "component", label: "Component" },
  { value: "virtual", label: "Virtual / computed" },
];

const RELATION_TYPES: { value: RelationType; label: string }[] = [
  { value: "belongsTo", label: "belongsTo · N:1 (or 1:1 if unique)" },
  { value: "hasMany", label: "hasMany · 1:N (inverse)" },
  { value: "hasOne", label: "hasOne · 1:1 (inverse)" },
  { value: "manyToMany", label: "manyToMany · M:N" },
  { value: "morphTo", label: "morphTo · polymorphic" },
];

const blankModel = (): ModelDef => ({
  name: "",
  table: "",
  primaryKey: "id",
  fields: [{ name: "title", type: "string", required: true }],
  relations: [],
  timestamps: true,
  softDelete: false,
  revisions: true,
  realtime: true,
  cache: { enabled: false, ttl: 60 },
  i18n: { enabled: false, locales: ["en", "it"], defaultLocale: "en" },
  drafts: false,
  workflow: { enabled: false, publishRoles: [] },
  singleton: false,
  search: { enabled: false, fields: [] },
});

const SEARCHABLE: FieldType[] = ["string", "text", "richtext", "enum", "uuid"];
const CONDITION_OPS: { value: FieldCondition["op"]; label: string }[] = [
  { value: "eq", label: "equals" },
  { value: "neq", label: "is not" },
  { value: "in", label: "is one of" },
  { value: "truthy", label: "is filled / on" },
  { value: "falsy", label: "is empty / off" },
];

export function SchemaPage({ selected }: { selected?: string }) {
  const { models, components, reload } = useSchema();
  const [creating, setCreating] = useState(false);
  const [componentEdit, setComponentEdit] = useState<ComponentDef | null>(null);
  const current = models.find((m) => m.name === selected);

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Schema" subtitle="Visual schema builder · every save generates a SQL migration + declarative JSON" buttonLabel="New model" onButtonClick={() => setCreating(true)} />
      <div className="grid gap-6 lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[260px_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          <Panel title="Models">
            {models.length === 0 ? (
              <div className="text-sm text-foreground-muted">No models.</div>
            ) : (
              <nav className="-mx-2 flex flex-col gap-0.5">
                {models.map((m) => (
                  <RouterLink
                    key={m.name}
                    href={`/schema/${m.name}`}
                    className={`flex items-center justify-between rounded-control px-2 py-1.5 text-sm ${m.name === selected ? "bg-white/10 text-foreground" : "text-foreground-muted hover:bg-white/5 hover:text-foreground"}`}
                  >
                    <span className="flex items-center gap-2">
                      <Boxes className="h-3.5 w-3.5" />
                      {m.name}
                    </span>
                    <span className="text-[11px] opacity-70">{m.fields.length + m.relations.length}</span>
                  </RouterLink>
                ))}
              </nav>
            )}
          </Panel>
          <Panel
            title="Components"
            actions={
              <Button size="xs" variant="ghost" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setComponentEdit({ name: "", fields: [{ name: "label", type: "string" }] })}>
                New
              </Button>
            }
          >
            {components.length === 0 ? (
              <div className="text-sm text-foreground-muted">Reusable field groups (SEO, addresses…).</div>
            ) : (
              <div className="-mx-2 flex flex-col gap-0.5">
                {components.map((c) => (
                  <button key={c.name} onClick={() => setComponentEdit(c)} className="flex items-center justify-between rounded-control px-2 py-1.5 text-left text-sm text-foreground-muted hover:bg-white/5 hover:text-foreground">
                    <span className="flex items-center gap-2">
                      <Puzzle className="h-3.5 w-3.5" />
                      {c.name}
                    </span>
                    <span className="text-[11px] opacity-70">{c.fields.length}</span>
                  </button>
                ))}
              </div>
            )}
          </Panel>
          <IntrospectionPanel onDone={reload} />
        </div>
        <div>
          {current ? (
            <ModelEditor key={current.name + JSON.stringify(current).length} initial={current} isNew={false} />
          ) : (
            <Empty icon={Layers} title="Select or create a model">
              Models become SQLite tables, REST endpoints <code>POST /api/&lt;model&gt;/query</code>, GraphQL types and TypeScript interfaces.
            </Empty>
          )}
        </div>
      </div>
      <Modal isOpen={creating} onClose={() => setCreating(false)} size="6xl">
        <ModalHeader>New model</ModalHeader>
        <ModalBody>
          <ModelEditor initial={blankModel()} isNew onSaved={() => setCreating(false)} />
        </ModalBody>
      </Modal>
      <Modal isOpen={!!componentEdit} onClose={() => setComponentEdit(null)} size="4xl">
        <ModalHeader>{componentEdit?.name ? `Component ${componentEdit.name}` : "New component"}</ModalHeader>
        <ModalBody>{componentEdit && <ComponentEditor initial={componentEdit} onDone={() => setComponentEdit(null)} />}</ModalBody>
      </Modal>
    </div>
  );
}

function IntrospectionPanel({ onDone }: { onDone: () => Promise<void> }) {
  const { data, reload } = useAsync(() => api.get<{ unmanaged: string[] }>("/system/tables"), []);
  const act = useAction();
  const tables = data?.unmanaged ?? [];
  return (
    <Panel title="Introspection" subtitle="Unmanaged SQLite tables">
      {tables.length === 0 ? (
        <div className="text-sm text-foreground-muted">No external tables to import.</div>
      ) : (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-1.5">
            {tables.map((t) => (
              <Badge key={t} size="sm" icon={<Database className="h-3 w-3" />}>
                {t}
              </Badge>
            ))}
          </div>
          <Button
            size="sm"
            variant="secondary"
            icon={<ArrowDownToLine className="h-4 w-4" />}
            onClick={async () => {
              const r = await act(() => api.post("/system/introspect", {}));
              if (r) {
                await onDone();
                await reload();
              }
            }}
          >
            Import without altering
          </Button>
        </div>
      )}
    </Panel>
  );
}

/* ------------------------------------------------------------------ model editor */

function ModelEditor({ initial, isNew, onSaved }: { initial: ModelDef; isNew: boolean; onSaved?: () => void }) {
  const { models, components, reload } = useSchema();
  // Each field remembers its original name, so a rename keeps the column's data.
  const [m, setM] = useState<ModelDef>(() => {
    const copy = structuredClone(initial);
    copy.fields = copy.fields.map((f) => ({ ...f, __orig: isNew ? undefined : f.name }) as FieldDef);
    return copy;
  });
  const [inverse, setInverse] = useState(true);
  const [openRules, setOpenRules] = useState<Record<number, boolean>>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const ro = !!m.introspected;

  const set = (patch: Partial<ModelDef>) => setM((x) => ({ ...x, ...patch }));
  const setField = (i: number, patch: Partial<FieldDef>) => {
    setM((x) => {
      const fields = [...x.fields];
      fields[i] = { ...fields[i], ...patch };
      return { ...x, fields };
    });
  };
  const setRel = (i: number, patch: Partial<RelationDef>) => setM((x) => ({ ...x, relations: x.relations.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));
  const removeField = (i: number) => {
    setM((x) => ({ ...x, fields: x.fields.filter((_, j) => j !== i) }));
  };
  const move = (i: number, dir: -1 | 1) =>
    setM((x) => {
      const f = [...x.fields];
      const j = i + dir;
      if (j < 0 || j >= f.length) return x;
      [f[i], f[j]] = [f[j], f[i]];
      return { ...x, fields: f };
    });

  const save = async () => {
    setBusy(true);
    const renames: Record<string, string> = {};
    const fields = m.fields.map(({ __orig, ...f }: any) => {
      if (__orig && __orig !== f.name) renames[__orig] = f.name;
      return f as FieldDef;
    });
    const body = { model: { ...m, fields, table: m.table || m.name }, renames, inverse };
    const res = await act(() => api.put(`/system/models/${m.name}`, body), isNew ? `Model ${m.name} created` : "Schema saved");
    setBusy(false);
    if (res) {
      await reload();
      onSaved?.();
      navigate(`/schema/${m.name}`);
    }
  };

  const targetOptions = models.filter((x) => x.name !== m.name || true).map((x) => ({ value: x.name, label: x.name }));

  return (
    <div className="flex flex-col gap-5">
      {!isNew && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 font-display text-xl font-semibold text-foreground">
              {m.name}
              {ro && <Badge size="sm">introspected · structure read-only</Badge>}
            </div>
            <div className="text-sm text-foreground-muted">
              table <code>{m.table}</code> · pk <code>{m.primaryKey}</code>
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" size="sm" href={`/content/${m.name}`}>
              Open content
            </Button>
            <Button variant="danger" size="sm" icon={<Trash2 className="h-4 w-4" />} onClick={() => setConfirmDelete(true)}>
              Delete
            </Button>
            <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save} isLoading={busy} disabled={!m.name}>
              Save & migrate
            </Button>
          </div>
        </div>
      )}

      <Panel title="Settings">
        <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          <Input label="Model name" value={m.name} disabled={!isNew} placeholder="posts" onChange={(v) => set({ name: v.replace(/[^a-zA-Z0-9_]/g, "") })} description="API, GraphQL and table name" />
          <Input label="Description" value={m.description ?? ""} onChange={(v) => set({ description: v })} />
          <Input label="Cache TTL (seconds)" type="number" value={String(m.cache.ttl)} onChange={(v) => set({ cache: { ...m.cache, ttl: Number(v) || 60 } })} disabled={!m.cache.enabled} />
        </div>
        <div className="mt-5 grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          <Switch checked={m.cache.enabled} onChange={(v) => set({ cache: { ...m.cache, enabled: v } })} label="Caching" description="Deterministic hash + tag invalidation" />
          <Switch checked={m.softDelete} onChange={(v) => set({ softDelete: v })} label="Soft delete" description="deleted_at, trash and restore" disabled={ro} />
          <Switch checked={m.revisions} onChange={(v) => set({ revisions: v })} label="Revision history" description="Snapshot before every change" />
          <Switch checked={m.timestamps} onChange={(v) => set({ timestamps: v })} label="Timestamps" description="created_at / updated_at" disabled={ro} />
          <Switch checked={m.realtime} onChange={(v) => set({ realtime: v })} label="Realtime" description="SSE events on /realtime" />
          <Switch checked={m.i18n.enabled} onChange={(v) => set({ i18n: { ...m.i18n, enabled: v } })} label="i18n" description="Per-locale variants with fallback" />
        </div>
        {m.i18n.enabled && (
          <div className="mt-4 grid gap-4 md:grid-cols-2">
            <Input label="Locales" value={m.i18n.locales.join(", ")} onChange={(v) => set({ i18n: { ...m.i18n, locales: v.split(",").map((s) => s.trim()).filter(Boolean) } })} />
            <Select label="Default locale" value={m.i18n.defaultLocale} onChange={(v) => set({ i18n: { ...m.i18n, defaultLocale: v } })} options={m.i18n.locales.map((l) => ({ value: l, label: l }))} />
          </div>
        )}
      </Panel>

      <PublishingPanel m={m} set={set} ro={ro} />

      <ModelPaginationPanel m={m} set={set} />

      <Panel
        title="Fields"
        subtitle={ro ? "Introspected tables are never altered" : "UNIQUE, NOT NULL, DEFAULT become SQLite constraints"}
        actions={
          !ro && (
            <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => set({ fields: [...m.fields, { name: `field_${m.fields.length + 1}`, type: "string" }] })}>
              Field
            </Button>
          )
        }
      >
        <div className="flex flex-col gap-3">
          {m.fields.map((f, i) => (
            <div key={i} className="rounded-control border border-border bg-white/[0.02] p-3">
              <div className="grid items-end gap-3 sm:grid-cols-[auto_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                <div className="flex flex-col pb-1">
                  <button disabled={ro} className="text-foreground-muted hover:text-foreground disabled:opacity-30" onClick={() => move(i, -1)} aria-label="Move up">
                    <GripVertical className="h-4 w-4" />
                  </button>
                </div>
                <Input size="sm" label="Name" value={f.name} disabled={ro} onChange={(v) => setField(i, { name: v.replace(/[^a-zA-Z0-9_]/g, "") })} />
                <Select size="sm" label="Type" value={f.type} disabled={ro} onChange={(v) => setField(i, { type: v as FieldType })} options={FIELD_TYPES} />
                {f.type === "enum" ? (
                  <Input size="sm" label="Values (comma-separated)" value={(f.enumValues ?? []).join(", ")} disabled={ro} onChange={(v) => setField(i, { enumValues: v.split(",").map((s) => s.trim()).filter(Boolean) })} />
                ) : f.type === "component" ? (
                  <Select size="sm" label="Component" value={f.component ?? ""} disabled={ro} onChange={(v) => setField(i, { component: v })} options={components.map((c) => ({ value: c.name, label: c.name }))} placeholder="Choose…" />
                ) : f.type === "virtual" ? (
                  <Input size="sm" label="SQL expression" value={f.expression ?? ""} disabled={ro} placeholder="length(title)" onChange={(v) => setField(i, { expression: v })} />
                ) : (
                  <Input size="sm" label="Default" value={f.default === undefined || f.default === null ? "" : String(f.default)} disabled={ro} placeholder={f.type === "datetime" ? "$now" : f.type === "uuid" ? "$uuid" : ""} onChange={(v) => setField(i, { default: v === "" ? undefined : ["integer", "float"].includes(f.type) && !v.startsWith("$") ? Number(v) : f.type === "boolean" ? v === "true" : v })} />
                )}
                <Button size="icon" variant="ghost" disabled={ro} aria-label="Remove field" className="h-(--ui-control-sm) w-(--ui-control-sm)" icon={<Trash2 className="h-4 w-4" />} onClick={() => removeField(i)} />
              </div>
              {f.type !== "virtual" && (
                <div className="mt-3 flex flex-wrap gap-x-5 gap-y-2 pl-7">
                  <Checkbox label="NOT NULL" checked={!!f.required} disabled={ro} onChange={(v) => setField(i, { required: v })} />
                  <Checkbox label="UNIQUE" checked={!!f.unique} disabled={ro} onChange={(v) => setField(i, { unique: v })} />
                  {m.i18n.enabled && ["string", "text", "json", "richtext"].includes(f.type) && <Checkbox label="Translatable" checked={!!f.translatable} onChange={(v) => setField(i, { translatable: v })} />}
                  {f.type === "component" && <Checkbox label="Repeatable" checked={!!f.repeatable} disabled={ro} onChange={(v) => setField(i, { repeatable: v })} />}
                  <button type="button" className="inline-flex items-center gap-1 text-sm text-foreground-muted hover:text-foreground" onClick={() => setOpenRules((o) => ({ ...o, [i]: !o[i] }))}>
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    Rules{(f.validation && Object.keys(f.validation).length) || f.condition ? " ·" : ""}
                    {f.validation && Object.keys(f.validation).length ? " validated" : ""}
                    {f.condition ? " conditional" : ""}
                  </button>
                </div>
              )}
              {f.type !== "virtual" && openRules[i] && <FieldRules f={f} others={m.fields.filter((o, j) => j !== i && o.type !== "virtual")} onChange={(patch) => setField(i, patch)} />}
            </div>
          ))}
          {m.fields.length === 0 && <div className="text-sm text-foreground-muted">No fields.</div>}
        </div>
      </Panel>

      <Panel
        title="Relations"
        subtitle="Foreign keys, join tables and polymorphic relations"
        actions={
          <Button size="sm" variant="secondary" icon={<Link2 className="h-4 w-4" />} disabled={!models.length} onClick={() => set({ relations: [...m.relations, { name: "", type: "belongsTo", target: models[0]?.name }] })}>
            Relation
          </Button>
        }
      >
        <div className="flex flex-col gap-3">
          {m.relations.map((r, i) => (
            <div key={i} className="rounded-control border border-border bg-white/[0.02] p-3">
              <div className="grid items-end gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto]">
                <Input size="sm" label="Name" value={r.name} onChange={(v) => setRel(i, { name: v.replace(/[^a-zA-Z0-9_]/g, "") })} placeholder="author" />
                <Select size="sm" label="Type" value={r.type} onChange={(v) => setRel(i, { type: v as RelationType, foreignKey: undefined })} options={RELATION_TYPES} />
                {r.type === "morphTo" ? (
                  <Select size="sm" multiple label="Allowed types" value={r.morphTypes ?? []} onChange={(v) => setRel(i, { morphTypes: v })} options={targetOptions} />
                ) : (
                  <Select size="sm" label="Target model" value={r.target ?? ""} onChange={(v) => setRel(i, { target: v })} options={targetOptions} />
                )}
                <Button size="icon" variant="ghost" aria-label="Remove relation" className="h-(--ui-control-sm) w-(--ui-control-sm)" icon={<Trash2 className="h-4 w-4" />} onClick={() => set({ relations: m.relations.filter((_, j) => j !== i) })} />
              </div>
              <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-foreground-muted">
                {r.type === "belongsTo" && (
                  <>
                    <Checkbox label="Required" checked={!!r.required} onChange={(v) => setRel(i, { required: v })} />
                    <Checkbox label="Unique (1:1)" checked={!!r.unique} onChange={(v) => setRel(i, { unique: v })} />
                    <span>column: <code className="text-foreground">{r.foreignKey || `${r.name || "rel"}_id`}</code></span>
                  </>
                )}
                {(r.type === "hasMany" || r.type === "hasOne") && <span>column on target: <code className="text-foreground">{r.foreignKey || `${m.name}_id`}</code></span>}
                {r.type === "manyToMany" && <span>join table: <code className="text-foreground">{r.through || [m.name, r.target].sort().join("_") + "_links"}</code></span>}
                {r.type === "morphTo" && <span>columns: <code className="text-foreground">{r.name || "rel"}_type, {r.name || "rel"}_id</code></span>}
              </div>
            </div>
          ))}
          {m.relations.length === 0 && <div className="text-sm text-foreground-muted">No relations.</div>}
          {m.relations.length > 0 && <Checkbox label="Automatically create the inverse relation on the target (hasMany / manyToMany)" checked={inverse} onChange={setInverse} />}
        </div>
      </Panel>

      {/* Static, not sticky: a sticky bar sat on top of the fields while scrolling. Existing models also have Save in the header. */}
      <div className="flex justify-end gap-2 pt-1">
        <Button icon={<Save className="h-4 w-4" />} onClick={save} isLoading={busy} disabled={!m.name}>
          {isNew ? "Create model" : "Save & migrate"}
        </Button>
      </div>

      <ConfirmModal
        isOpen={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        tone="danger"
        title={`Delete ${m.name}?`}
        question={m.introspected ? "The model is removed from the APIs. The table stays intact." : "The table and all its data will be deleted (DROP TABLE)."}
        detail="The migration is recorded."
        confirmLabel="Delete"
        onConfirm={async () => {
          const ok = await act(() => api.del(`/system/models/${m.name}`), "Model deleted");
          setConfirmDelete(false);
          if (ok) {
            await reload();
            navigate("/schema");
          }
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ components */

function ComponentEditor({ initial, onDone }: { initial: ComponentDef; onDone: () => void }) {
  const { reload } = useSchema();
  const [c, setC] = useState<ComponentDef>(() => structuredClone(initial));
  const act = useAction();
  const isNew = !initial.name;
  const types = useMemo(() => FIELD_TYPES.filter((t) => !["component", "virtual", "media"].includes(t.value)), []);
  const setField = (i: number, patch: Partial<FieldDef>) => setC((x) => ({ ...x, fields: x.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) }));
  useEffect(() => setC(structuredClone(initial)), [initial]);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Input label="Name" value={c.name} disabled={!isNew} onChange={(v) => setC({ ...c, name: v.replace(/[^a-zA-Z0-9_]/g, "") })} placeholder="seo" />
        <Input label="Description" value={c.description ?? ""} onChange={(v) => setC({ ...c, description: v })} />
      </div>
      {c.fields.map((f, i) => (
        <div key={i} className="grid items-end gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto]">
          <Input size="sm" label="Field" value={f.name} onChange={(v) => setField(i, { name: v.replace(/[^a-zA-Z0-9_]/g, "") })} />
          <Select size="sm" label="Type" value={f.type} onChange={(v) => setField(i, { type: v as FieldType })} options={types} />
          <div className="pb-2">
            <Checkbox label="Required" checked={!!f.required} onChange={(v) => setField(i, { required: v })} />
          </div>
          <Button size="icon" variant="ghost" aria-label="Remove" className="h-(--ui-control-sm) w-(--ui-control-sm)" icon={<Trash2 className="h-4 w-4" />} onClick={() => setC({ ...c, fields: c.fields.filter((_, j) => j !== i) })} />
        </div>
      ))}
      <ModalFooter>
        {!isNew && (
          <Button variant="danger" onClick={async () => (await act(() => api.del(`/system/components/${c.name}`), "Component deleted")) && (await reload(), onDone())}>
            Delete
          </Button>
        )}
        <Button variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => setC({ ...c, fields: [...c.fields, { name: "", type: "string" }] })}>
          Field
        </Button>
        <Button
          icon={<Save className="h-4 w-4" />}
          disabled={!c.name}
          onClick={async () => {
            if (await act(() => api.put(`/system/components/${c.name}`, c), "Component saved")) {
              await reload();
              onDone();
            }
          }}
        >
          Save
        </Button>
      </ModalFooter>
    </div>
  );
}

/* ------------------------------------------------------------------ pagination override */

const INHERIT = { value: "inherit", label: "Inherit" };

function ModelPaginationPanel({ m, set }: { m: ModelDef; set: (patch: Partial<ModelDef>) => void }) {
  const { pagination } = useSchema();
  const g = pagination?.global;
  const p: ModelPagination = m.pagination ?? {};
  const patch = (next: ModelPagination) => {
    const clean = Object.fromEntries(Object.entries({ ...p, ...next }).filter(([, v]) => v !== undefined && v !== null && !Number.isNaN(v as any))) as ModelPagination;
    set({ pagination: Object.keys(clean).length ? clean : undefined });
  };
  const num = (k: "defaultLimit" | "maxLimit" | "includeLimit") => (v: string) => patch({ [k]: v === "" ? undefined : Number(v) });
  const orderFields = [m.primaryKey, ...(m.timestamps ? ["created_at", "updated_at"] : []), ...m.fields.filter((f) => !["json", "component"].includes(f.type)).map((f) => f.name)];
  const label = (opts: { value: string; label: string }[], v?: string) => opts.find((o) => o.value === v)?.label ?? v;
  const overridden = Object.keys(p).length;

  return (
    <Panel
      title="Pagination"
      subtitle={overridden ? `${overridden} setting(s) override the defaults in Settings → Pagination` : "Inherits Settings → Pagination. Fill a field only to override it for this model."}
      actions={
        overridden ? (
          <Button size="sm" variant="ghost" onClick={() => set({ pagination: undefined })}>
            Reset to defaults
          </Button>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-4">
        <div className="grid items-start gap-4 md:grid-cols-3">
          <Input label="Default limit" type="number" value={p.defaultLimit == null ? "" : String(p.defaultLimit)} placeholder={g ? `${g.defaultLimit} (inherited)` : ""} onChange={num("defaultLimit")} />
          <Input label="Max limit" type="number" value={p.maxLimit == null ? "" : String(p.maxLimit)} placeholder={g ? `${g.maxLimit} (inherited)` : ""} onChange={num("maxLimit")} />
          <Input label="Include limit" type="number" value={p.includeLimit == null ? "" : String(p.includeLimit)} placeholder={g ? `${g.includeLimit} (inherited)` : ""} onChange={num("includeLimit")} description="When this model is loaded through include" />
        </div>
        <div className="grid items-start gap-4 md:grid-cols-2 2xl:grid-cols-4">
          <Select label="Total count" value={p.countTotal ?? "inherit"} options={[{ ...INHERIT, label: `Inherit · ${label(COUNT_OPTIONS, g?.countTotal) ?? ""}` }, ...COUNT_OPTIONS]} onChange={(v) => patch({ countTotal: (v === "inherit" ? undefined : v) as any })} />
          <Select label="Pagination mode" value={p.mode ?? "inherit"} options={[{ ...INHERIT, label: `Inherit · ${label(MODE_OPTIONS, g?.mode) ?? ""}` }, ...MODE_OPTIONS]} onChange={(v) => patch({ mode: (v === "inherit" ? undefined : v) as any })} />
          <Select
            label="Default order"
            value={p.defaultOrder?.field ?? "none"}
            options={[{ value: "none", label: `None · ${m.primaryKey} asc` }, ...orderFields.map((f) => ({ value: f, label: f }))]}
            onChange={(v) => patch({ defaultOrder: v && v !== "none" ? { field: v, direction: p.defaultOrder?.direction ?? "desc" } : undefined })}
          />
          <Select
            label="Direction"
            value={p.defaultOrder?.direction ?? "desc"}
            disabled={!p.defaultOrder}
            options={[
              { value: "desc", label: "Descending" },
              { value: "asc", label: "Ascending" },
            ]}
            onChange={(v) => p.defaultOrder && patch({ defaultOrder: { ...p.defaultOrder, direction: v as "asc" | "desc" } })}
          />
        </div>
        <div className="text-xs text-foreground-muted">
          Typical overrides: event logs → max 100, count never, cursor only. Small lookup tables → default 250. Saved with the model (no SQL migration needed).
        </div>
      </div>
    </Panel>
  );
}

/** Drafts, review workflow, preview, singleton and full-text search for a model. */
function PublishingPanel({ m, set, ro }: { m: ModelDef; set: (patch: Partial<ModelDef>) => void; ro: boolean }) {
  const roles = useAsync(() => api.get<{ name: string }[]>("/system/roles"), []);
  const workflow = m.workflow ?? { enabled: false, publishRoles: [] };
  const search = m.search ?? { enabled: false, fields: [] };
  const searchable = m.fields.filter((f) => SEARCHABLE.includes(f.type));
  const roleOptions = (roles.data ?? []).map((r) => r.name).filter((r) => r !== "admin" && r !== "public");
  return (
    <Panel title="Publishing & search" subtitle={ro ? "Drafts and singletons need a managed table" : "Drafts, approval, preview links and full-text search"}>
      <div className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
        <Switch checked={!!m.drafts} disabled={ro} onChange={(v) => set({ drafts: v, workflow: v ? workflow : { ...workflow, enabled: false } })} label="Drafts & publishing" description="Draft, scheduled and published states; the public API sees published only" />
        <Switch checked={workflow.enabled} disabled={ro || !m.drafts} onChange={(v) => set({ workflow: { ...workflow, enabled: v } })} label="Approval workflow" description="Editors submit for review; approvers publish" />
        <Switch checked={!!m.singleton} disabled={ro} onChange={(v) => set({ singleton: v })} label="Singleton" description="A single record, e.g. site settings or the home page" />
        <Switch
          checked={search.enabled}
          onChange={(v) => set({ search: { enabled: v, fields: v && !search.fields.length ? searchable.map((f) => f.name) : search.fields } })}
          label="Full-text search"
          description="SQLite FTS5 index, ranked results, prefix matching"
          disabled={!searchable.length}
        />
      </div>
      {workflow.enabled && (
        <div className="mt-5">
          <div className="mb-2 text-sm font-medium text-foreground">Who can publish</div>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            <Checkbox label="admin" checked disabled onChange={() => {}} />
            {roleOptions.map((r) => (
              <Checkbox
                key={r}
                label={r}
                checked={workflow.publishRoles.includes(r)}
                onChange={(v) => set({ workflow: { ...workflow, publishRoles: v ? [...workflow.publishRoles, r] : workflow.publishRoles.filter((x) => x !== r) } })}
              />
            ))}
          </div>
          <div className="mt-1 text-xs text-foreground-muted">Other roles with update access can save drafts and submit them for review.</div>
        </div>
      )}
      {search.enabled && (
        <div className="mt-5">
          <div className="mb-2 text-sm font-medium text-foreground">Indexed fields</div>
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {searchable.map((f) => (
              <Checkbox
                key={f.name}
                label={f.name}
                checked={search.fields.includes(f.name)}
                onChange={(v) => set({ search: { ...search, fields: v ? [...search.fields, f.name] : search.fields.filter((x) => x !== f.name) } })}
              />
            ))}
          </div>
        </div>
      )}
      {m.drafts && (
        <div className="mt-5">
          <Input
            label="Preview URL"
            value={m.previewUrl ?? ""}
            placeholder="https://example.com/blog/{slug}?preview={token}"
            onChange={(v) => set({ previewUrl: v || undefined })}
            description="Your site's page for this record. {field} takes a record value, {token} a signed preview token your site passes to GET /preview/:model/:id."
          />
        </div>
      )}
    </Panel>
  );
}

/** Validation rules and the show-only-when condition of one field. */
function FieldRules({ f, others, onChange }: { f: FieldDef; others: FieldDef[]; onChange: (patch: Partial<FieldDef>) => void }) {
  const v = f.validation ?? {};
  const setV = (patch: Partial<FieldValidation>) => {
    const next = Object.fromEntries(Object.entries({ ...v, ...patch }).filter(([, x]) => x !== undefined && x !== "")) as FieldValidation;
    onChange({ validation: Object.keys(next).length ? next : undefined });
  };
  const num = (x: string) => (x === "" ? undefined : Number(x));
  const isNumber = f.type === "integer" || f.type === "float";
  const isText = ["string", "text", "richtext"].includes(f.type);
  const c = f.condition;
  const target = others.find((o) => o.name === c?.field);
  const needsValue = c && (c.op === "eq" || c.op === "neq" || c.op === "in");
  return (
    <div className="mt-3 grid gap-4 border-t border-border pt-3 pl-7">
      {(isNumber || isText) && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {isNumber ? (
            <>
              <Input size="sm" label="Minimum" type="number" value={v.min === undefined ? "" : String(v.min)} onChange={(x) => setV({ min: num(x) })} />
              <Input size="sm" label="Maximum" type="number" value={v.max === undefined ? "" : String(v.max)} onChange={(x) => setV({ max: num(x) })} />
            </>
          ) : (
            <>
              <Input size="sm" label="Min length" type="number" value={v.minLength === undefined ? "" : String(v.minLength)} onChange={(x) => setV({ minLength: num(x) })} />
              <Input size="sm" label="Max length" type="number" value={v.maxLength === undefined ? "" : String(v.maxLength)} onChange={(x) => setV({ maxLength: num(x) })} />
            </>
          )}
          {f.type === "string" || f.type === "text" ? (
            <>
              <Select
                size="sm"
                label="Format"
                placeholder="Any"
                value={v.format ?? ""}
                onChange={(x) => setV({ format: (x || undefined) as FieldValidation["format"] })}
                options={[
                  { value: "", label: "Any" },
                  { value: "email", label: "Email" },
                  { value: "url", label: "URL" },
                  { value: "slug", label: "Slug" },
                ]}
              />
              <Input size="sm" label="Pattern (regex)" value={v.pattern ?? ""} placeholder="^[A-Z]{3}$" onChange={(x) => setV({ pattern: x })} />
            </>
          ) : (
            <div className="hidden xl:block xl:col-span-2" />
          )}
          <div className="sm:col-span-2 xl:col-span-4">
            <Input size="sm" label="Error message" value={v.message ?? ""} placeholder="Shown instead of the default error" onChange={(x) => setV({ message: x })} />
          </div>
        </div>
      )}
      <div className="grid items-end gap-3 sm:grid-cols-3">
        <Select
          size="sm"
          label="Show only when"
          placeholder="Always shown"
          value={c?.field ?? ""}
          onChange={(x) => onChange({ condition: x ? { field: x, op: c?.op ?? "truthy", value: c?.value } : undefined })}
          options={[{ value: "", label: "Always shown" }, ...others.map((o) => ({ value: o.name, label: o.name }))]}
        />
        {c && <Select size="sm" label="Condition" value={c.op} onChange={(x) => onChange({ condition: { ...c, op: x as FieldCondition["op"] } })} options={CONDITION_OPS} />}
        {needsValue &&
          (target?.type === "enum" && c.op !== "in" ? (
            <Select size="sm" label="Value" value={String(c.value ?? "")} onChange={(x) => onChange({ condition: { ...c, value: x } })} options={(target.enumValues ?? []).map((e) => ({ value: e, label: e }))} />
          ) : target?.type === "boolean" && c.op !== "in" ? (
            <Select size="sm" label="Value" value={String(!!c.value)} onChange={(x) => onChange({ condition: { ...c, value: x === "true" } })} options={[{ value: "true", label: "true" }, { value: "false", label: "false" }]} />
          ) : (
            <Input
              size="sm"
              label={c.op === "in" ? "Values (comma-separated)" : "Value"}
              value={Array.isArray(c.value) ? c.value.join(", ") : String(c.value ?? "")}
              onChange={(x) => onChange({ condition: { ...c, value: c.op === "in" ? x.split(",").map((y) => y.trim()).filter(Boolean) : target && ["integer", "float"].includes(target.type) && x !== "" ? Number(x) : x } })}
            />
          ))}
      </div>
      {c && f.required && <div className="text-xs text-foreground-muted">Required only while the condition holds (checked by the API, no NOT NULL in the table).</div>}
    </div>
  );
}
