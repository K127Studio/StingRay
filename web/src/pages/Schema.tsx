import { useEffect, useMemo, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Card, Checkbox, Code, Fieldset, Heading, Input, Nav, Paragraph, Select, Switch, Text } from "@dem-ui/core/base";
import { DeleteButton, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { ArrowDownToLine, Boxes, Database, GripVertical, Layers, Link2, Plus, Puzzle, Save, SlidersHorizontal, Trash2 } from "lucide-react";
import { useSchema } from "../App";
import { api, type ComponentDef, type FieldCondition, type FieldDef, type FieldValidation, type FieldType, type IndexDef, type ModelDef, type ModelPagination, type RelationDef, type RelationType } from "../lib/api";
import { Editable, useAccess } from "../lib/access";
import { COUNT_OPTIONS, MODE_OPTIONS } from "./PaginationSettings";
import { navigate } from "../lib/router";
import { Empty, Panel, preview, useAction, useAsync, useToast } from "../lib/ui";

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
  { value: "password", label: "Password (hashed)" },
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

/** The server ignores or refuses an index on these. */
const UNINDEXABLE: FieldType[] = ["virtual", "password", "json", "component", "richtext"];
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
  const edit = useAccess().canEdit("schema");
  const [creating, setCreating] = useState(false);
  const [componentEdit, setComponentEdit] = useState<ComponentDef | null>(null);
  const current = models.find((m) => m.name === selected);

  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Schema" subtitle="Visual schema builder · every save generates a SQL migration + declarative JSON" buttonLabel={edit ? "New model" : undefined} onButtonClick={() => setCreating(true)} />
      <Box className="grid gap-6 lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[260px_minmax(0,1fr)]">
        <Box className="flex flex-col gap-4">
          <Panel title="Models">
            {models.length === 0 ? (
              <Paragraph size="sm" isMuted>No models.</Paragraph>
            ) : (
              <Nav className="-mx-2 flex flex-col gap-0.5">
                {models.map((m) => (
                  <Button key={m.name} variant="nav" size="row" href={`/schema/${m.name}`} aria-current={m.name === selected ? "page" : undefined} icon={<Boxes className="h-3.5 w-3.5" />}>
                    {m.name}
                    <Text className="ml-auto text-[11px] opacity-70">{m.fields.length + m.relations.length}</Text>
                  </Button>
                ))}
              </Nav>
            )}
          </Panel>
          <Panel
            title="Components"
            actions={
              edit && <Button size="xs" variant="primary" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setComponentEdit({ name: "", fields: [{ name: "label", type: "string" }] })}>
                New
              </Button>
            }
          >
            {components.length === 0 ? (
              <Paragraph size="sm" isMuted>Reusable field groups (SEO, addresses…).</Paragraph>
            ) : (
              <Box className="-mx-2 flex flex-col gap-0.5">
                {components.map((c) => (
                  <Button key={c.name} variant="nav" size="row" onClick={() => setComponentEdit(c)} icon={<Puzzle className="h-3.5 w-3.5" />}>
                    {c.name}
                    <Text className="ml-auto text-[11px] opacity-70">{c.fields.length}</Text>
                  </Button>
                ))}
              </Box>
            )}
          </Panel>
          {edit && <IntrospectionPanel onDone={reload} />}
        </Box>
        <Box>
          {current ? (
            <ModelEditor key={current.name + JSON.stringify(current).length} initial={current} isNew={false} />
          ) : (
            <Empty icon={Layers} title="Select or create a model">
              Models become database tables, REST endpoints <Code>POST /api/&lt;model&gt;/query</Code>, GraphQL types and TypeScript interfaces.
            </Empty>
          )}
        </Box>
      </Box>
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
    </Box>
  );
}

function IntrospectionPanel({ onDone }: { onDone: () => Promise<void> }) {
  const { data, reload } = useAsync(() => api.get<{ unmanaged: string[] }>("/system/tables"), []);
  const act = useAction();
  const tables = data?.unmanaged ?? [];
  return (
    <Panel title="Introspection" subtitle="Tables of the database that no model describes">
      {tables.length === 0 ? (
        <Paragraph size="sm" isMuted>No external tables to import.</Paragraph>
      ) : (
        <Box className="flex flex-col gap-3">
          <Box className="flex flex-wrap gap-1.5">
            {tables.map((t) => (
              <Badge key={t} icon={<Database className="h-3 w-3" />}>
                {t}
              </Badge>
            ))}
          </Box>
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
        </Box>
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
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const toast = useToast();
  const ro = !!m.introspected;

  const set = (patch: Partial<ModelDef>) => setM((x) => ({ ...x, ...patch }));
  const setField = (i: number, patch: Partial<FieldDef>) => {
    setM((x) => {
      const fields = [...x.fields];
      const { name } = fields[i];
      fields[i] = { ...fields[i], ...patch };
      // Indexes on several fields follow a rename.
      const indexes = patch.name === undefined ? x.indexes : x.indexes?.map((d) => ({ ...d, fields: d.fields.map((n) => (n === name ? patch.name! : n)) }));
      return { ...x, fields, indexes };
    });
  };
  const setRel = (i: number, patch: Partial<RelationDef>) => setM((x) => ({ ...x, relations: x.relations.map((r, j) => (j === i ? { ...r, ...patch } : r)) }));
  const removeField = (i: number) => {
    setM((x) => ({ ...x, fields: x.fields.filter((_, j) => j !== i), indexes: x.indexes?.map((d) => ({ ...d, fields: d.fields.filter((n) => n !== x.fields[i].name) })) }));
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
    const indexes = (m.indexes ?? []).filter((i) => i.fields.length);
    const body = { model: { ...m, fields, indexes, table: m.table || m.name }, renames, inverse };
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
    <Box className="flex flex-col gap-5">
      {!isNew && (
        <Box className="flex flex-wrap items-center justify-between gap-3">
          <Box>
            <Heading level={2} size="xl" className="flex items-center gap-2">
              {m.name}
              {ro && <Badge>introspected · structure read-only</Badge>}
            </Heading>
            <Paragraph size="sm" isMuted>
              table <Code>{m.table}</Code> · pk <Code>{m.primaryKey}</Code>
            </Paragraph>
          </Box>
          <Box className="flex flex-wrap gap-2">
            <Button variant="secondary" size="sm" href={`/content/${m.name}`}>
              Open content
            </Button>
            <Editable section="schema"><DeleteButton
              title={`Delete ${m.name}?`}
              question={m.introspected ? "The model is removed from the APIs. The table stays intact." : "The table and all its data will be deleted (DROP TABLE)."}
              detail="The migration is recorded."
              buttonProps={{ size: "sm", variant: "danger" }}
              onDelete={() => api.del(`/system/models/${m.name}`)}
              onDeleted={async () => {
                toast("ok", "Model deleted");
                await reload();
                navigate("/schema");
              }}
            >
              Delete
            </DeleteButton>
            <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={save} isLoading={busy} disabled={!m.name}>
              Save & migrate
            </Button></Editable>
          </Box>
        </Box>
      )}

      <Panel title="Settings">
        <Box className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          <Input label="Model name" value={m.name} disabled={!isNew} placeholder="posts" onChange={(v) => set({ name: v.replace(/[^a-zA-Z0-9_]/g, "") })} description="API, GraphQL and table name" />
          <Input label="Description" value={m.description ?? ""} onChange={(v) => set({ description: v })} />
          <Input label="Cache TTL (seconds)" type="number" value={String(m.cache.ttl)} onChange={(v) => set({ cache: { ...m.cache, ttl: Number(v) || 60 } })} disabled={!m.cache.enabled} />
        </Box>
        <Box className="mt-5 grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
          <Switch checked={m.cache.enabled} onChange={(v) => set({ cache: { ...m.cache, enabled: v } })} label="Caching" description="Repeated queries are answered from memory; a write drops the answers it changes" />
          <Switch checked={m.softDelete} onChange={(v) => set({ softDelete: v })} label="Soft delete" description="deleted_at, trash and restore" disabled={ro} />
          <Switch checked={m.revisions} onChange={(v) => set({ revisions: v })} label="Revision history" description="Snapshot before every change" />
          <Switch checked={m.timestamps} onChange={(v) => set({ timestamps: v })} label="Timestamps" description="created_at / updated_at" disabled={ro} />
          <Switch checked={m.realtime} onChange={(v) => set({ realtime: v })} label="Realtime" description="SSE events on /realtime" />
          <Switch checked={m.i18n.enabled} onChange={(v) => set({ i18n: { ...m.i18n, enabled: v } })} label="i18n" description="Per-locale variants with fallback" />
        </Box>
        {m.i18n.enabled && (
          <Box className="mt-4 grid gap-4 md:grid-cols-2">
            <Input label="Locales" value={m.i18n.locales.join(", ")} onChange={(v) => set({ i18n: { ...m.i18n, locales: v.split(",").map((s) => s.trim()).filter(Boolean) } })} />
            <Select label="Default locale" value={m.i18n.defaultLocale} onChange={(v) => set({ i18n: { ...m.i18n, defaultLocale: v } })} options={m.i18n.locales.map((l) => ({ value: l, label: l }))} />
          </Box>
        )}
      </Panel>

      <PublishingPanel m={m} set={set} ro={ro} />

      <ModelPaginationPanel m={m} set={set} />

      <Panel
        title="Fields"
        subtitle={ro ? "Introspected tables are never altered" : "UNIQUE, NOT NULL, DEFAULT become constraints of the database"}
        actions={
          !ro && (
            <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} onClick={() => set({ fields: [...m.fields, { name: `field_${m.fields.length + 1}`, type: "string" }] })}>
              Field
            </Button>
          )
        }
      >
        <Box className="flex flex-col gap-3">
          {m.fields.map((f, i) => (
            <Card key={i} variant="inset" className="p-3">
              <Box className="grid items-end gap-3 sm:grid-cols-[auto_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_auto]">
                <Box className="flex flex-col pb-1">
                  <Button variant="text" size="text" disabled={ro} onClick={() => move(i, -1)} aria-label="Move up" icon={<GripVertical className="h-4 w-4" />} />
                </Box>
                <Input size="sm" label="Name" value={f.name} disabled={ro} onChange={(v) => setField(i, { name: v.replace(/[^a-zA-Z0-9_]/g, "") })} />
                <Select size="sm" label="Type" value={f.type} disabled={ro} onChange={(v) => setField(i, { type: v as FieldType })} options={FIELD_TYPES} />
                {f.type === "enum" ? (
                  <Input size="sm" label="Values (comma-separated)" value={(f.enumValues ?? []).join(", ")} disabled={ro} onChange={(v) => setField(i, { enumValues: v.split(",").map((s) => s.trim()).filter(Boolean) })} />
                ) : f.type === "component" ? (
                  <Select size="sm" label="Component" value={f.component ?? ""} disabled={ro} onChange={(v) => setField(i, { component: v })} options={components.map((c) => ({ value: c.name, label: c.name }))} placeholder="Choose…" />
                ) : f.type === "virtual" ? (
                  <Input size="sm" label="SQL expression" value={f.expression ?? ""} disabled={ro} placeholder="length(title)" onChange={(v) => setField(i, { expression: v })} />
                ) : f.type === "password" ? (
                  <Text size="xs" isMuted className="self-center pt-5">Never returned. Check it with POST /api/{m.name || "model"}/verify</Text>
                ) : (
                  <Input size="sm" label="Default" value={f.default === undefined || f.default === null ? "" : String(f.default)} disabled={ro} placeholder={f.type === "datetime" ? "$now" : f.type === "uuid" ? "$uuid" : ""} onChange={(v) => setField(i, { default: v === "" ? undefined : ["integer", "float"].includes(f.type) && !v.startsWith("$") ? Number(v) : f.type === "boolean" ? v === "true" : v })} />
                )}
                <Button size="icon-sm" variant="ghost" disabled={ro} aria-label="Remove field" icon={<Trash2 className="h-4 w-4" />} onClick={() => removeField(i)} />
              </Box>
              {f.type !== "virtual" && (
                <Box className="mt-3 flex flex-wrap gap-x-5 gap-y-2 pl-7">
                  <Checkbox label="NOT NULL" checked={!!f.required} disabled={ro} onChange={(v) => setField(i, { required: v })} />
                  {f.type !== "password" && <Checkbox label="UNIQUE" checked={!!f.unique} disabled={ro} onChange={(v) => setField(i, { unique: v })} />}
                  {!UNINDEXABLE.includes(f.type) && (
                    <Checkbox label="INDEX" title={f.unique ? "UNIQUE already makes an index" : "Filters and sorting on this field stay fast with many records"} checked={!!f.index || !!f.unique} disabled={ro || !!f.unique} onChange={(v) => setField(i, { index: v })} />
                  )}
                  {["string", "text"].includes(f.type) && !ro && (
                    <Checkbox label="TEXT INDEX" title="Finding a piece of text (_contains, _startsWith, _endsWith) stays fast with many records, from three characters up" checked={!!f.textIndex} onChange={(v) => setField(i, { textIndex: v })} />
                  )}
                  {m.i18n.enabled && ["string", "text", "json", "richtext"].includes(f.type) && <Checkbox label="Translatable" checked={!!f.translatable} onChange={(v) => setField(i, { translatable: v, ...(v && { perLanguage: false }) })} />}
                  {(f.perLanguage || (m.i18n.enabled && ["string", "text", "json"].includes(f.type))) && <Checkbox label="Every language inside" title={'The value itself is JSON keyed by language: {"en": "Hello", "it": "Ciao"}'} checked={!!f.perLanguage} onChange={(v) => setField(i, { perLanguage: v, ...(v && { translatable: false }) })} />}
                  {f.type === "component" && <Checkbox label="Repeatable" checked={!!f.repeatable} disabled={ro} onChange={(v) => setField(i, { repeatable: v })} />}
                  <Button variant="text" size="text" className="gap-1 text-sm" aria-expanded={!!openRules[i]} onClick={() => setOpenRules((o) => ({ ...o, [i]: !o[i] }))} icon={<SlidersHorizontal className="h-3.5 w-3.5" />}>
                    Rules{(f.validation && Object.keys(f.validation).length) || f.condition ? " ·" : ""}
                    {f.validation && Object.keys(f.validation).length ? " validated" : ""}
                    {f.condition ? " conditional" : ""}
                  </Button>
                </Box>
              )}
              {f.type !== "virtual" && openRules[i] && <FieldRules f={f} others={m.fields.filter((o, j) => j !== i && o.type !== "virtual" && o.type !== "password")} onChange={(patch) => setField(i, patch)} />}
            </Card>
          ))}
          {m.fields.length === 0 && <Paragraph size="sm" isMuted>No fields.</Paragraph>}
        </Box>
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
        <Box className="flex flex-col gap-3">
          {m.relations.map((r, i) => (
            <Card key={i} variant="inset" className="p-3">
              <Box className="grid items-end gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto]">
                <Input size="sm" label="Name" value={r.name} onChange={(v) => setRel(i, { name: v.replace(/[^a-zA-Z0-9_]/g, "") })} placeholder="author" />
                <Select size="sm" label="Type" value={r.type} onChange={(v) => setRel(i, { type: v as RelationType, foreignKey: undefined })} options={RELATION_TYPES} />
                {r.type === "morphTo" ? (
                  <Select size="sm" multiple label="Allowed types" value={r.morphTypes ?? []} onChange={(v) => setRel(i, { morphTypes: v })} options={targetOptions} />
                ) : (
                  <Select size="sm" label="Target model" value={r.target ?? ""} onChange={(v) => setRel(i, { target: v })} options={targetOptions} />
                )}
                <Button size="icon-sm" variant="ghost" aria-label="Remove relation" icon={<Trash2 className="h-4 w-4" />} onClick={() => set({ relations: m.relations.filter((_, j) => j !== i) })} />
              </Box>
              <Box className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-foreground-muted">
                {r.type === "belongsTo" && (
                  <>
                    <Checkbox label="Required" checked={!!r.required} onChange={(v) => setRel(i, { required: v })} />
                    <Checkbox label="Unique (1:1)" checked={!!r.unique} onChange={(v) => setRel(i, { unique: v })} />
                    <Text>column: <Code className="text-foreground">{r.foreignKey || `${r.name || "rel"}_id`}</Code></Text>
                  </>
                )}
                {(r.type === "hasMany" || r.type === "hasOne") && <Text>column on target: <Code className="text-foreground">{r.foreignKey || `${m.name}_id`}</Code></Text>}
                {r.type === "manyToMany" && <Text>join table: <Code className="text-foreground">{r.through || [m.name, r.target].sort().join("_") + "_links"}</Code></Text>}
                {r.type === "morphTo" && <Text>columns: <Code className="text-foreground">{r.name || "rel"}_type, {r.name || "rel"}_id</Code></Text>}
              </Box>
            </Card>
          ))}
          {m.relations.length === 0 && <Paragraph size="sm" isMuted>No relations.</Paragraph>}
          {m.relations.length > 0 && <Checkbox label="Automatically create the inverse relation on the target (hasMany / manyToMany)" checked={inverse} onChange={setInverse} />}
        </Box>
      </Panel>

      {!ro && <IndexesPanel m={m} set={set} />}

      {/* Static, not sticky: a sticky bar sat on top of the fields while scrolling. Existing models also have Save in the header. */}
      <Box className="flex justify-end gap-2 pt-1">
        <Editable section="schema"><Button icon={<Save className="h-4 w-4" />} onClick={save} isLoading={busy} disabled={!m.name}>
          {isNew ? "Create model" : "Save & migrate"}
        </Button></Editable>
      </Box>

    </Box>
  );
}

/* ------------------------------------------------------------------ components */

function ComponentEditor({ initial, onDone }: { initial: ComponentDef; onDone: () => void }) {
  const { reload } = useSchema();
  const edit = useAccess().canEdit("schema");
  const [c, setC] = useState<ComponentDef>(() => structuredClone(initial));
  const act = useAction();
  const toast = useToast();
  const isNew = !initial.name;
  const types = useMemo(() => FIELD_TYPES.filter((t) => !["component", "virtual", "media", "password"].includes(t.value)), []);
  const setField = (i: number, patch: Partial<FieldDef>) => setC((x) => ({ ...x, fields: x.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) }));
  useEffect(() => setC(structuredClone(initial)), [initial]);
  return (
    <Box className="flex flex-col gap-4">
      <Box className="grid gap-4 md:grid-cols-2">
        <Input label="Name" value={c.name} disabled={!isNew} onChange={(v) => setC({ ...c, name: v.replace(/[^a-zA-Z0-9_]/g, "") })} placeholder="seo" />
        <Input label="Description" value={c.description ?? ""} onChange={(v) => setC({ ...c, description: v })} />
      </Box>
      {c.fields.map((f, i) => (
        <Box key={i} className="grid items-end gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto]">
          <Input size="sm" label="Field" value={f.name} onChange={(v) => setField(i, { name: v.replace(/[^a-zA-Z0-9_]/g, "") })} />
          <Select size="sm" label="Type" value={f.type} onChange={(v) => setField(i, { type: v as FieldType })} options={types} />
          <Box className="pb-2">
            <Checkbox label="Required" checked={!!f.required} onChange={(v) => setField(i, { required: v })} />
          </Box>
          <Button size="icon-sm" variant="ghost" aria-label="Remove" icon={<Trash2 className="h-4 w-4" />} onClick={() => setC({ ...c, fields: c.fields.filter((_, j) => j !== i) })} />
        </Box>
      ))}
      {edit && <ModalFooter>
        {!isNew && (
          <DeleteButton question={`Delete the component "${c.name}"?`} buttonProps={{ variant: "danger" }} onDelete={() => api.del(`/system/components/${c.name}`)} onDeleted={async () => (toast("ok", "Component deleted"), await reload(), onDone())}>
            Delete
          </DeleteButton>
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
      </ModalFooter>}
    </Box>
  );
}

/* ------------------------------------------------------------------ indexes */

/** Indexes on several columns. One field alone has its own checkbox. */
function IndexesPanel({ m, set }: { m: ModelDef; set: (patch: Partial<ModelDef>) => void }) {
  const indexes = m.indexes ?? [];
  const columns = [
    ...m.fields.filter((f) => f.name && !UNINDEXABLE.includes(f.type)).map((f) => f.name),
    ...m.relations.filter((r) => r.type === "belongsTo" && r.name).map((r) => r.foreignKey || `${r.name}_id`),
    ...(m.timestamps ? ["created_at", "updated_at"] : []),
    ...(m.drafts ? ["_status", "_published_at"] : []),
  ];
  const patch = (i: number, next: Partial<IndexDef>) => set({ indexes: indexes.map((d, j) => (j === i ? { ...d, ...next } : d)) });
  /** One choice per position; the last is empty and adds one. Choosing "none" takes the column out. */
  const choose = (i: number, at: number, value: string) => {
    const fields = [...indexes[i].fields];
    if (value) fields[at] = value;
    else fields.splice(at, 1);
    patch(i, { fields });
  };
  return (
    <Panel
      title="Indexes"
      subtitle="On several columns together. For one field, tick INDEX on it"
      actions={
        <Button size="sm" variant="secondary" icon={<Plus className="h-4 w-4" />} disabled={!columns.length} onClick={() => set({ indexes: [...indexes, { fields: [] }] })}>
          Index
        </Button>
      }
    >
      <Box className="flex flex-col gap-3">
        {indexes.map((d, i) => {
          const free = columns.filter((c) => !d.fields.includes(c));
          return (
            <Card key={i} variant="inset" className="p-3">
              <Box className="flex flex-wrap items-end gap-3">
                {[...d.fields, ...(free.length ? [""] : [])].map((name, at) => (
                  <Box key={at} className="w-44">
                    <Select
                      size="sm"
                      label={at === 0 ? "Column" : "Then"}
                      placeholder="Add…"
                      value={name}
                      onChange={(v) => choose(i, at, v)}
                      options={[...(name ? [{ value: "", label: "None" }, { value: name, label: name }] : []), ...free.map((c) => ({ value: c, label: c }))]}
                    />
                  </Box>
                ))}
                <Box className="ml-auto flex items-center gap-3 pb-1">
                  <Checkbox label="Unique together" checked={!!d.unique} onChange={(v) => patch(i, { unique: v || undefined })} />
                  <Button size="icon-sm" variant="ghost" aria-label="Remove index" icon={<Trash2 className="h-4 w-4" />} onClick={() => set({ indexes: indexes.filter((_, j) => j !== i) })} />
                </Box>
              </Box>
            </Card>
          );
        })}
        <Paragraph size="xs" isMuted>
          Order counts: first the columns you filter by, then the one you sort by, e.g. <Code>category</Code> then <Code>created_at</Code>. Relations and the default order have their index already. Each index makes writes a little slower.
        </Paragraph>
      </Box>
    </Panel>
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
  const orderFields = [m.primaryKey, ...(m.timestamps ? ["created_at", "updated_at"] : []), ...m.fields.filter((f) => !["json", "component", "password"].includes(f.type)).map((f) => f.name)];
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
      <Box className="flex flex-col gap-4">
        <Box className="grid items-start gap-4 md:grid-cols-3">
          <Input label="Default limit" type="number" value={p.defaultLimit == null ? "" : String(p.defaultLimit)} placeholder={g ? `${g.defaultLimit} (inherited)` : ""} onChange={num("defaultLimit")} />
          <Input label="Max limit" type="number" value={p.maxLimit == null ? "" : String(p.maxLimit)} placeholder={g ? `${g.maxLimit} (inherited)` : ""} onChange={num("maxLimit")} />
          <Input label="Include limit" type="number" value={p.includeLimit == null ? "" : String(p.includeLimit)} placeholder={g ? `${g.includeLimit} (inherited)` : ""} onChange={num("includeLimit")} description="When this model is loaded through include" />
        </Box>
        <Box className="grid items-start gap-4 md:grid-cols-2 2xl:grid-cols-4">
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
        </Box>
        <Paragraph size="xs" isMuted>
          Typical overrides: event logs → max 100, count never, cursor only. Small lookup tables → default 250. The default order gets an index by itself.
        </Paragraph>
      </Box>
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
      <Box className="grid gap-4 md:grid-cols-2 2xl:grid-cols-3">
        <Switch checked={!!m.drafts} disabled={ro} onChange={(v) => set({ drafts: v, workflow: v ? workflow : { ...workflow, enabled: false } })} label="Drafts & publishing" description="Draft, scheduled and published states; the public API sees published only" />
        <Switch checked={workflow.enabled} disabled={ro || !m.drafts} onChange={(v) => set({ workflow: { ...workflow, enabled: v } })} label="Approval workflow" description="Editors submit for review; approvers publish" />
        <Switch checked={!!m.singleton} disabled={ro} onChange={(v) => set({ singleton: v })} label="Singleton" description="A single record, e.g. site settings or the home page" />
        <Switch
          checked={search.enabled}
          onChange={(v) => set({ search: { enabled: v, fields: v && !search.fields.length ? searchable.map((f) => f.name) : search.fields } })}
          label="Full-text search"
          description="Every word, also only its beginning; the best matches first"
          disabled={!searchable.length}
        />
      </Box>
      {workflow.enabled && (
        <Fieldset legend="Who can publish" className="mt-5">
          <Box className="flex flex-wrap gap-x-5 gap-y-2">
            <Checkbox label="admin" checked disabled onChange={() => {}} />
            {roleOptions.map((r) => (
              <Checkbox
                key={r}
                label={r}
                checked={workflow.publishRoles.includes(r)}
                onChange={(v) => set({ workflow: { ...workflow, publishRoles: v ? [...workflow.publishRoles, r] : workflow.publishRoles.filter((x) => x !== r) } })}
              />
            ))}
          </Box>
          <Paragraph size="xs" isMuted className="mt-1">Other roles with update access can save drafts and submit them for review.</Paragraph>
        </Fieldset>
      )}
      {search.enabled && (
        <Fieldset legend="Indexed fields" className="mt-5">
          <Box className="flex flex-wrap gap-x-5 gap-y-2">
            {searchable.map((f) => (
              <Checkbox
                key={f.name}
                label={f.name}
                checked={search.fields.includes(f.name)}
                onChange={(v) => set({ search: { ...search, fields: v ? [...search.fields, f.name] : search.fields.filter((x) => x !== f.name) } })}
              />
            ))}
          </Box>
        </Fieldset>
      )}
      {m.drafts && (
        <Box className="mt-5">
          <Input
            label="Preview URL"
            value={m.previewUrl ?? ""}
            placeholder="https://example.com/blog/{slug}?preview={token}"
            onChange={(v) => set({ previewUrl: v || undefined })}
            description="Your site's page for this record. {field} takes a record value, {token} a signed preview token your site passes to GET /preview/:model/:id."
          />
        </Box>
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
  const isText = ["string", "text", "richtext", "password"].includes(f.type);
  const c = f.condition;
  const target = others.find((o) => o.name === c?.field);
  const needsValue = c && (c.op === "eq" || c.op === "neq" || c.op === "in");
  return (
    <Box className="mt-3 grid gap-4 border-t border-border pt-3 pl-7">
      {(isNumber || isText) && (
        <Box className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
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
            <Box className="hidden xl:block xl:col-span-2" />
          )}
          <Box className="sm:col-span-2 xl:col-span-4">
            <Input size="sm" label="Error message" value={v.message ?? ""} placeholder="Shown instead of the default error" onChange={(x) => setV({ message: x })} />
          </Box>
        </Box>
      )}
      <Box className="grid items-end gap-3 sm:grid-cols-3">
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
      </Box>
      {c && f.required && <Paragraph size="xs" isMuted>Required only while the condition holds (checked by the API, no NOT NULL in the table).</Paragraph>}
    </Box>
  );
}
