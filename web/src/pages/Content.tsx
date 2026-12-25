import { useEffect, useMemo, useState } from "react";
import { FormNote, LocaleTabs, TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Card, CardContent, Code, Del, Fieldset, Heading, Image, Input, Ins, Link, Paragraph, Select, Strong, Switch, Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow, Text, Textarea, Time } from "@dem-ui/core/base";
import { Accordion, DataTable, DeleteButton, FilterButton, ListToolbar, Modal, ModalBody, ModalFooter, ModalHeader, Pagination, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { ArchiveRestore, CalendarClock, Check, Download, Eye, History, Languages, Lock, MessageSquare, Plus, RotateCcw, Search, Send, Table2, Trash2, Undo2, Upload } from "lucide-react";
import { useSchema } from "../App";
import { api, apiUrl, download, session, type FieldCondition, type FieldDef, type ModelAccess, type ModelDef } from "../lib/api";
import { useAccess } from "../lib/access";
import { RichTextEditor } from "../components/RichTextEditor";
import { CodeArea, Empty, FileButton, fmtDate, JsonField, Loading, useAction, useAsync, useToast, preview } from "../lib/ui";

export function ContentIndex() {
  const models = useSchema().models.filter((m) => m.access?.read);
  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Content" subtitle="Browse, filter, create and edit the records of every table" />
      {models.length === 0 ? (
        <Empty icon={Table2} title="No models yet">
          Create a model in the <Link href="/schema">schema builder</Link>.
        </Empty>
      ) : (
        <Box className="grid auto-rows-fr gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {models.map((m) => (
            <Link key={m.name} href={`/content/${m.name}`} variant="inherit" className="block h-full">
              {/* h-full + flex column: every card in a row has the same height, the feature row sits at the bottom. */}
              <Card interactive className="h-full">
                <CardContent className="flex h-full flex-col gap-4">
                  <Box className="flex items-start gap-3">
                    <Box className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-foreground/5">
                      <Table2 className="h-4 w-4 text-foreground-muted" />
                    </Box>
                    <Box className="min-w-0 flex-1">
                      <Heading level={3} isTruncated size="lg" className="leading-tight">{m.name}</Heading>
                      <Paragraph isTruncated isMono size="xs" isMuted className="mt-0.5">{m.description || `table ${m.table} · pk ${m.primaryKey}`}</Paragraph>
                    </Box>
                  </Box>
                  <Box className="grid grid-cols-2 gap-2">
                    {[
                      [m.fields.length, m.fields.length === 1 ? "field" : "fields"],
                      [m.relations.length, m.relations.length === 1 ? "relation" : "relations"],
                    ].map(([n, label]) => (
                      <Box key={label as string} className="px-3 py-2 flex flex-col items-center">
                        <Paragraph size="lg" weight="semibold" className="font-display leading-none text-foreground">{n}</Paragraph>
                        <Text as="div" isMuted className="mt-1 text-md">{label}</Text>
                      </Box>
                    ))}
                  </Box>
                  <Box className="mt-auto flex min-h-6 flex-wrap items-center gap-1.5">
                    {m.cache.enabled && <Badge variant="primary">cache {m.cache.ttl}s</Badge>}
                    {m.softDelete && <Badge>soft delete</Badge>}
                    {m.i18n.enabled && <Badge>i18n</Badge>}
                    {m.singleton && <Badge variant="primary">singleton</Badge>}
                    {m.drafts && <Badge>{m.workflow?.enabled ? "drafts · approval" : "drafts"}</Badge>}
                    {m.search?.enabled && <Badge>search</Badge>}
                    {m.introspected && <Badge variant="warning">introspected</Badge>}
                    {!m.cache.enabled && !m.softDelete && !m.i18n.enabled && !m.introspected && !m.singleton && !m.drafts && !m.search?.enabled && <Text size="xs" isMuted>Standard table</Text>}
                  </Box>
                </CardContent>
              </Card>
            </Link>
          ))}
        </Box>
      )}
    </Box>
  );
}

/** Same rule as the API: is a conditional field shown (and required) for these values? */
export function conditionMet(c: FieldCondition | undefined, values: Record<string, any>) {
  if (!c) return true;
  const v = values[c.field];
  switch (c.op) {
    case "eq":
      return v == c.value || (v === undefined && c.value === null);
    case "neq":
      return !(v == c.value);
    case "in":
      return Array.isArray(c.value) && c.value.some((x) => x == v);
    case "truthy":
      return !(v === null || v === undefined || v === "" || v === false || v === 0 || (Array.isArray(v) && !v.length));
    case "falsy":
      return v === null || v === undefined || v === "" || v === false || v === 0 || (Array.isArray(v) && !v.length);
  }
}

/** Text of a rich text document, for table cells. */
const richPlain = (node: any): string => (!node || typeof node !== "object" ? "" : node.type === "text" ? (node.text ?? "") : (node.content ?? []).map(richPlain).join(node.type === "doc" ? " " : ""));

const STATUS_BADGE: Record<string, { label: string; variant: any }> = {
  draft: { label: "draft", variant: "neutral" },
  in_review: { label: "in review", variant: "warning" },
  published: { label: "published", variant: "success" },
};

function StatusBadge({ row }: { row: any }) {
  const st = STATUS_BADGE[row._status] ?? STATUS_BADGE.draft;
  return (
    <Text className="flex flex-wrap items-center gap-1">
      <Badge variant={st.variant}>
        {st.label}
      </Badge>
      {row._publish_at && (
        <Badge variant="primary" title={`Publishes ${fmtDate(row._publish_at)}`}>
          scheduled
        </Badge>
      )}
      {row._status === "published" && row._draft && (
        <Badge variant="warning">
          {row._draft.__review ? "changes in review" : "unpublished changes"}
        </Badge>
      )}
    </Text>
  );
}

const labelField = (m: ModelDef) => m.fields.find((f) => ["string", "text"].includes(f.type) && f.type !== ("virtual" as any))?.name ?? m.primaryKey;

const FULL: ModelAccess = { read: true, create: true, update: true, delete: true, whole: true, hidden: [], readonly: [] };

/** The models as this person sees them: without the fields their role hides. */
function useContentModels() {
  const { models } = useSchema();
  return useMemo(
    () =>
      models.map((m) => {
        const hidden = m.access?.hidden ?? [];
        return hidden.length ? { ...m, fields: m.fields.filter((f) => !hidden.includes(f.name)), relations: m.relations.filter((r) => !r.foreignKey || !hidden.includes(r.foreignKey)) } : m;
      }),
    [models],
  );
}

export function ContentPage({ model: name }: { model: string }) {
  const models = useContentModels();
  const model = models.find((m) => m.name === name);
  const [page, setPage] = useState(0);
  // Rows per page is a preference of whoever uses the admin, kept in this browser, separate from API defaults.
  const [pageSize, setPageSize] = useState(() => Number(localStorage.getItem("stingray:pageSize")) || 20);
  // Cursor-only models: cursors[i] opens page i (page 0 = null).
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" }>({ key: "", dir: "desc" });
  const [search, setSearch] = useState("");
  const [whereText, setWhereText] = useState("{}");
  const [showFilter, setShowFilter] = useState(false);
  const [trash, setTrash] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState<Record<string, any> | null>(null);
  const [importing, setImporting] = useState(false);
  const [status, setStatus] = useState("");
  const act = useAction();
  const toast = useToast();
  const fts = !!model?.search?.enabled;

  const where = useMemo(() => {
    let w: any = {};
    try {
      w = JSON.parse(whereText || "{}");
    } catch {
      /* invalid json: ignored until fixed */
    }
    if (status === "scheduled") w = Object.keys(w).length ? { _and: [w, { _publish_at: { _null: false } }] } : { _publish_at: { _null: false } };
    else if (status) w = Object.keys(w).length ? { _and: [w, { _status: status }] } : { _status: status };
    if (model && search.trim() && !fts) {
      const text = model.fields.filter((f) => ["string", "text", "enum", "uuid"].includes(f.type)).map((f) => ({ [f.name]: { _contains: search.trim() } }));
      if (text.length) w = Object.keys(w).length ? { _and: [w, { _or: text }] } : { _or: text };
    }
    return w;
  }, [whereText, search, model, status, fts]);

  const pk = model?.primaryKey ?? "id";
  const eff = model?.effectivePagination;
  const cursorMode = eff?.mode === "cursor";
  const limit = Math.min(pageSize, eff?.maxLimit ?? pageSize);
  const { data, error, loading, reload } = useAsync(
    () =>
      model
        ? api.post(`/api/${name}/query`, {
            where,
            limit,
            ...(fts && search.trim() ? { search: search.trim() } : {}),
            ...(cursorMode ? { cursor: cursors[page] ?? null } : { offset: page * limit }),
            // No explicit sort: let the model's defaultOrder apply, else newest first.
            ...(sort.key ? { orderBy: { [sort.key]: sort.dir } } : eff?.defaultOrder ? {} : { orderBy: { [pk]: "desc" } }),
            ...(eff?.countTotal === "onRequest" ? { count: true } : {}),
            ...(trash ? { onlyDeleted: true } : {}),
          })
        : Promise.resolve(null),
    [name, model?.name, page, limit, sort.key, sort.dir, JSON.stringify(where), trash, cursorMode, fts ? search : ""],
  );
  // ?open=<id> (from the review queue): open that record.
  useEffect(() => {
    const open = new URLSearchParams(window.location.search).get("open");
    if (!open || !model) return;
    history.replaceState(null, "", window.location.pathname);
    setEditing({ [model.primaryKey]: model.primaryKeyType === "TEXT" || isNaN(Number(open)) ? open : Number(open) });
  }, [model?.name]);
  // A singleton has one record: open it (or a new one) as soon as the page loads.
  const [singletonOpened, setSingletonOpened] = useState<string | null>(null);
  useEffect(() => {
    if (model?.singleton && data && singletonOpened !== name && !trash) {
      setSingletonOpened(name);
      if (data.data?.[0] || model.access?.create) setEditing(data.data?.[0] ?? {});
    }
  }, [data, model?.singleton, name]);

  useEffect(() => {
    setPage(0);
    setCursors([null]);
  }, [JSON.stringify(where), trash, limit, sort.key, sort.dir, fts ? search : ""]);
  useEffect(() => {
    const next = data?.meta?.nextCursor;
    if (cursorMode && next) setCursors((c) => (c[page + 1] === next ? c : [...c.slice(0, page + 1), next]));
  }, [data, cursorMode, page]);

  if (!model) return <Text as="div" isMuted>Model not found.</Text>;
  const may = model.access ?? FULL;

  const visible = [
    ...model.fields.filter((f) => !["json", "component", "text", "password"].includes(f.type)).slice(0, 6),
    ...model.relations.filter((r) => r.type === "belongsTo").slice(0, 2).map((r) => ({ name: r.foreignKey!, type: "integer" }) as FieldDef),
  ];
  const columns = [
    { key: pk, header: pk, sortable: true, className: "w-16 tabular-nums text-foreground-muted" },
    ...visible.map((f) => ({
      key: f.name,
      header: f.name,
      sortable: true,
      render: (row: any) =>
        f.type === "boolean" ? (
          <Badge variant={row[f.name] ? "success" : "neutral"}>
            {row[f.name] ? "yes" : "no"}
          </Badge>
        ) : f.type === "enum" ? (
          row[f.name] ? <Badge>{row[f.name]}</Badge> : "—"
        ) : f.type === "datetime" ? (
          fmtDate(row[f.name])
        ) : f.type === "richtext" ? (
          <Text isTruncated className="block max-w-[280px]">{richPlain(row[f.name]) || "—"}</Text>
        ) : (
          <Text isTruncated className="block max-w-[280px]">{preview(row[f.name])}</Text>
        ),
    })),
    ...(model.drafts ? [{ key: "_status", header: "status", sortable: true, render: (r: any) => <StatusBadge row={r} /> }] : []),
    ...(model.timestamps ? [{ key: "updated_at", header: "updated", sortable: true, render: (r: any) => <Text isMuted>{fmtDate(r.updated_at)}</Text> }] : []),
  ];
  const total: number | undefined = data?.meta?.total;
  const pages = total === undefined ? undefined : Math.max(Math.ceil(total / limit), 1);
  const sizes = [...new Set([10, 20, 50, 100, 200].filter((n) => n <= (eff?.maxLimit ?? 200)).concat(eff && eff.maxLimit < 200 ? [eff.maxLimit] : []))].sort((a, b) => a - b);
  const countLabel = total === undefined ? "count off" : `${total} ${total === 1 ? "record" : "records"}`;

  return (
    <Box className="flex flex-col gap-5">
      <TabHeading title={model.name} subtitle={`${countLabel}${trash ? " in trash" : ""}${cursorMode ? " · cursor pagination" : ""} · POST /api/${model.name}/query${data?.meta?.cached ? " · from cache" : ""}`}>
        {may.create && (
          <Button variant="secondary" size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setImporting(true)}>
            Import
          </Button>
        )}
        {may.whole && (
          <>
            <Button variant="secondary" size="sm" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download(`/system/data/${name}/export?format=csv`, `${name}.csv`))}>
              CSV
            </Button>
            <Button variant="secondary" size="sm" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download(`/system/data/${name}/export?format=json`, `${name}.json`))}>
              JSON
            </Button>
          </>
        )}
        {may.create && !trash && !(model.singleton && (data?.data?.length ?? 0) > 0) && (
          <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing({})}>
            New
          </Button>
        )}
      </TabHeading>

      <ListToolbar search={search} onSearchChange={setSearch} searchPlaceholder={fts ? "Full-text search…" : "Search text fields…"}>
        {model.drafts && (
          <Box className="w-40">
            <Select
              size="sm"
              aria-label="Status"
              value={status || "all"}
              onChange={(v) => setStatus(v === "all" ? "" : v)}
              options={[
                { value: "all", label: "All statuses" },
                { value: "draft", label: "Draft" },
                { value: "in_review", label: "In review" },
                { value: "published", label: "Published" },
                { value: "scheduled", label: "Scheduled" },
              ]}
            />
          </Box>
        )}
        <FilterButton size="sm" variant={showFilter ? "accent" : "outline"} label="Advanced filter" aria-expanded={showFilter} onClick={() => setShowFilter((s) => !s)} />
        {model.softDelete && may.whole && <Switch size="sm" checked={trash} onChange={setTrash} label="Trash" />}
        {selected.length > 0 && !trash && (
          <DeleteButton
            title="Bulk delete"
            question={`Delete ${selected.length} record(s) in a single transaction?`}
            detail={model.softDelete ? "They will be moved to the trash." : "This cannot be undone."}
            buttonProps={{ size: "sm", variant: "danger" }}
            onDelete={() => api.post(`/api/${name}/bulkDelete`, { ids: selected })}
            onDeleted={() => (toast("ok", `${selected.length} record(s) deleted`), setSelected([]), reload())}
          >
            Delete {selected.length}
          </DeleteButton>
        )}
      </ListToolbar>
      {showFilter && (
        <Box className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
          <CodeArea value={whereText} onChange={setWhereText} rows={5} placeholder='{ "status": { "_eq": "published" } }' />
          <Paragraph size="xs" isMuted className="leading-relaxed">
            Operators: <Code>_eq _neq _gt _gte _lt _lte _in _nin _contains _startsWith _endsWith _null _between</Code>. Combinators <Code>_and _or _not</Code>. Relation filters:{" "}
            <Code>{`{ "author": { "name": { "_eq": "Ada" } } }`}</Code>
          </Paragraph>
        </Box>
      )}

      {error && <FormNote tone="danger">{error}</FormNote>}

      <DataTable
        data={data?.data ?? []}
        columns={columns as any}
        keyExtractor={(r: any) => String(r[pk])}
        isLoading={loading && !data}
        density="compact"
        selectedIds={trash || !may.delete ? undefined : selected}
        onSelectionChange={setSelected}
        sortKey={sort.key}
        sortDirection={sort.dir}
        onSortChange={(key, dir) => setSort({ key, dir })}
        onRowClick={(r: any) => !trash && setEditing(r)}
        emptyState={trash ? "Trash is empty." : "No records."}
        rowActions={
          trash && (may.update || may.delete)
            ? (r: any) => (
                <Box className="flex gap-1">
                  <Button size="xs" variant="ghost" icon={<ArchiveRestore className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.post(`/system/trash/${name}/${r[pk]}/restore`), "Restored")) && reload()}>
                    Restore
                  </Button>
                  <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.del(`/system/trash/${name}/${r[pk]}`), "Permanently deleted")) && reload()}>
                    Delete
                  </Button>
                </Box>
              )
            : undefined
        }
      />

      <Pagination
        page={page + 1}
        // Without a total only the next page is known.
        pageCount={pages ?? page + (data?.meta?.hasMore ? 2 : 1)}
        onPageChange={(n) => setPage(n - 1)}
        info={
          <Box className="flex items-center gap-3">
            <Text>{pages === undefined ? `Page ${page + 1}` : `Page ${page + 1} of ${pages}`}</Text>
            <Box className="w-28">
              <Select
                size="sm"
                aria-label="Rows per page"
                value={String(limit)}
                options={sizes.map((n) => ({ value: String(n), label: `${n} / page` }))}
                onChange={(v) => {
                  setPageSize(Number(v));
                  localStorage.setItem("stingray:pageSize", v);
                }}
              />
            </Box>
          </Box>
        }
      />

      {editing && (
        <RecordModal
          model={model}
          record={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
      {importing && <ImportModal model={model} onClose={() => setImporting(false)} onDone={() => (setImporting(false), reload())} />}
    </Box>
  );
}

/* ------------------------------------------------------------------ record editor */

function useOptions(target?: string) {
  const models = useContentModels();
  const tm = models.find((m) => m.name === target && m.access?.read !== false);
  const { data } = useAsync(
    () => (tm ? api.post(`/api/${tm.name}/query`, { limit: 500, select: [...new Set([tm.primaryKey, labelField(tm)])], orderBy: { [tm.primaryKey]: "asc" } }) : Promise.resolve(null)),
    [target],
  );
  return (data?.data ?? []).map((r: any) => ({ value: String(r[tm!.primaryKey]), label: `${r[labelField(tm!)] ?? ""} · #${r[tm!.primaryKey]}` }));
}

function RelationSelect({ label, target, value, onChange, multiple }: { label: string; target: string; value: any; onChange: (v: any) => void; multiple?: boolean }) {
  const options = useOptions(target);
  if (multiple)
    return <Select multiple searchable label={label} options={options} value={(value ?? []).map(String)} onChange={(v) => onChange(v.map((x) => (isNaN(Number(x)) ? x : Number(x))))} placeholder="None" />;
  return (
    <Select
      searchable
      label={label}
      placeholder="— none —"
      options={[{ value: "", label: "— none —" }, ...options]}
      value={value == null ? "" : String(value)}
      onChange={(v) => onChange(v === "" ? null : isNaN(Number(v)) ? v : Number(v))}
    />
  );
}

function MediaSelect({ label, value, onChange }: { label: string; value: any; onChange: (v: any) => void }) {
  const { data } = useAsync(() => api.get<any[]>("/system/media"), []);
  const { data: folders } = useAsync(() => api.get<{ id: number; name: string; parent_id: number | null }[]>("/system/media/folders"), []);
  const current = data?.find((m: any) => m.id === value);
  // Start in the folder of the file already chosen; "all" lists every file.
  const [folder, setFolder] = useState<string | null>(null);
  const shownFolder = folder ?? (current ? (current.folder_id ? String(current.folder_id) : "root") : "all");
  const files = (data ?? []).filter((m: any) => shownFolder === "all" || (shownFolder === "root" ? !m.folder_id : String(m.folder_id) === shownFolder));
  // Folder names with their path, e.g. "Blog / 2026".
  const byId = new Map((folders ?? []).map((x) => [x.id, x]));
  const path = (id: number): string => {
    const x = byId.get(id);
    return x ? (x.parent_id && byId.has(x.parent_id) ? `${path(x.parent_id)} / ${x.name}` : x.name) : "";
  };
  const folderOptions = [
    { value: "all", label: "All files" },
    { value: "root", label: "Not in a folder" },
    ...(folders ?? []).map((x) => ({ value: String(x.id), label: path(x.id) })).sort((p, q) => p.label.localeCompare(q.label)),
  ];
  return (
    <Box className="flex items-end gap-3">
      {current?.mime?.startsWith("image/") && <Image src={`${apiUrl(current.url)}?w=96&h=96&fit=cover&format=webp`} alt={current.alt ?? ""} roundness="control" className="h-11 w-11 shrink-0 border border-border" />}
      {(folders?.length ?? 0) > 0 && (
        <Box className="w-40 shrink-0">
          <Select label="Folder" value={shownFolder} onChange={setFolder} options={folderOptions} />
        </Box>
      )}
      <Box className="min-w-0 flex-1">
        <Select
          searchable
          label={label}
          placeholder="— none —"
          options={[
            { value: "", label: "— none —" },
            // The chosen file stays selectable even when the folder filter hides it.
            ...(current && !files.includes(current) ? [current] : []).concat(files).map((m: any) => ({ value: String(m.id), label: `${m.title || m.original_name} · #${m.id}` })),
          ]}
          value={value == null ? "" : String(value)}
          onChange={(v) => onChange(v ? Number(v) : null)}
        />
      </Box>
    </Box>
  );
}

function FieldInput({ f, value, onChange, isNew }: { f: FieldDef; value: any; onChange: (v: any) => void; isNew?: boolean }) {
  const label = `${f.name}${f.required ? " *" : ""}`;
  switch (f.type) {
    case "boolean":
      return <Switch checked={!!value} onChange={onChange} label={f.name} />;
    case "integer":
    case "float":
      return <Input label={label} type="number" step={f.type === "float" ? "any" : "1"} value={value == null ? "" : String(value)} onChange={(v) => onChange(v === "" ? null : Number(v))} />;
    case "text":
      return <Textarea rows={4} label={label} value={value ?? ""} onChange={onChange} />;
    case "richtext":
      return <RichTextEditor label={label} value={value} onChange={onChange} />;
    case "datetime":
      return <Input type="datetime-local" label={label} value={value ? new Date(value).toISOString().slice(0, 16) : ""} onChange={(v) => onChange(v ? new Date(v).toISOString() : null)} />;
    case "date":
      return <Input type="date" label={label} value={value ?? ""} onChange={(v) => onChange(v || null)} />;
    case "enum":
      return <Select label={label} options={[...(f.required ? [] : [{ value: "", label: "—" }]), ...(f.enumValues ?? []).map((v) => ({ value: v, label: v }))]} value={value ?? ""} onChange={(v) => onChange(v || null)} />;
    case "media":
      return <MediaSelect label={label} value={value} onChange={onChange} />;
    case "json":
    case "component":
      return (
        <Box className="md:col-span-2">
          <JsonField rows={5} label={`${label}${f.type === "component" ? ` · component ${f.component}${f.repeatable ? "[]" : ""}` : ""}`} value={value} onChange={(v, ok) => ok && onChange(v)} />
        </Box>
      );
    case "virtual":
      return <Input label={`${f.name} (computed)`} value={preview(value, 200)} disabled />;
    case "password":
      return <Input type="password" autoComplete="new-password" label={label} value={value ?? ""} onChange={onChange} placeholder={isNew ? "" : "Leave empty to keep the current one"} description="Stored as a hash, never shown again" />;
    default:
      return <Input label={label} value={value ?? ""} onChange={onChange} />;
  }
}

function RecordModal({ model, record, onClose, onSaved }: { model: ModelDef; record: Record<string, any>; onClose: () => void; onSaved: () => void }) {
  const pk = model.primaryKey;
  const isNew = record[pk] === undefined;
  const id = record[pk];
  const act = useAction();
  const toast = useToast();
  const [values, setValues] = useState<Record<string, any>>({});
  // The live row as stored (status, schedule, pending draft), for the publishing controls.
  const [row, setRow] = useState<Record<string, any>>(record);
  const [loaded, setLoaded] = useState(isNew);
  const [busy, setBusy] = useState<string | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const { models } = useSchema();
  const mayRead = (name?: string) => models.find((x) => x.name === name)?.access?.read !== false;
  const m2m = model.relations.filter((r) => r.type === "manyToMany" && mayRead(r.target));
  const pkOf = (name?: string) => models.find((x) => x.name === name)?.primaryKey ?? "id";
  const may = model.access ?? FULL;
  const canComment = ["write", "custom"].includes(useAccess().level("content"));
  const viewOnly = isNew ? !may.create : !may.update;
  const lock = useRecordLock(model.name, isNew || viewOnly ? undefined : id);
  const blocked = !isNew && lock.state === "held-by-other";

  const load = async () => {
    const include = Object.fromEntries(m2m.map((r) => [r.name, true]));
    const r = await api.post(`/api/${model.name}/query`, { where: { [pk]: id }, include, limit: 1 });
    const live = r.data[0] ?? record;
    const v: Record<string, any> = { ...live };
    for (const rel of m2m) v[rel.name] = (live[rel.name] ?? []).map((x: any) => x[pkOf(rel.target)]);
    // A published record with pending changes: edit the pending version.
    if (model.drafts && live._draft) {
      const { __links, __review, __translations, ...cols } = live._draft;
      Object.assign(v, cols);
      for (const [name, ids] of Object.entries(__links ?? {})) v[name] = ids;
    }
    setRow(live);
    setValues(v);
    setLoaded(true);
  };
  useEffect(() => {
    if (!isNew) load();
  }, []);
  /** Status and pending draft only: what is being typed in the form stays. */
  const refreshRow = async () => {
    const r = await api.post(`/api/${model.name}/query`, { where: { [pk]: id }, limit: 1 });
    if (r.data[0]) setRow((x) => ({ ...x, ...r.data[0] }));
  };

  const set = (k: string, v: any) => setValues((x) => ({ ...x, [k]: v }));
  const shown = (f: FieldDef) => conditionMet(f.condition, values);

  const payload = () => {
    const out: Record<string, any> = {};
    for (const f of model.fields) if (f.type !== "virtual" && !may.readonly.includes(f.name) && f.name in values && (shown(f) || values[f.name] === null)) out[f.name] = values[f.name];
    for (const r of model.relations) {
      if (r.type === "belongsTo" && r.foreignKey! in values && !may.readonly.includes(r.foreignKey!)) out[r.foreignKey!] = values[r.foreignKey!];
      if (r.type === "manyToMany" && r.name in values) out[r.name] = values[r.name];
      if (r.type === "morphTo" && values[`${r.name}_type`]) out[r.name] = { type: values[`${r.name}_type`], id: values[`${r.name}_id`] };
    }
    if (isNew && model.primaryKeyType === "TEXT" && values[pk]) out[pk] = values[pk];
    return out;
  };

  const run = async (key: string, fn: () => Promise<any>, msg: string, close = true) => {
    setBusy(key);
    const res = await act(fn, msg);
    setBusy(null);
    if (res && close) onSaved();
    return res;
  };

  /** Saves the form as a draft; returns the record id (new records get one here). */
  const saveDraftFirst = async (): Promise<any> => {
    if (isNew) {
      const res = await api.post(`/api/${model.name}`, { ...payload(), _status: "draft" });
      return res.data[pk];
    }
    await api.post(`/api/${model.name}/${id}/draft`, payload());
    return id;
  };

  const save = () => run("save", () => (isNew ? api.post(`/api/${model.name}`, payload()) : api.patch(`/api/${model.name}/${id}`, payload())), isNew ? "Record created" : "Record updated");
  const saveDraft = () => run("draft", saveDraftFirst, row._status === "published" ? "Changes saved as draft: the live version is unchanged" : "Draft saved");
  const publish = () =>
    run(
      "publish",
      async () => {
        if (isNew) return api.post(`/api/${model.name}`, { ...payload(), _status: "published" });
        const target = await saveDraftFirst();
        return api.post(`/api/${model.name}/${target}/publish`, {});
      },
      "Published",
    );
  const schedule = (at: string) =>
    run(
      "schedule",
      async () => {
        const target = await saveDraftFirst();
        return api.post(`/api/${model.name}/${target}/publish`, { at });
      },
      `Scheduled for ${fmtDate(at)}`,
    );
  const preview = async () => {
    setBusy("preview");
    // Open the tab now (popup blockers allow it inside the click), fill it once the link is ready.
    const tab = window.open("about:blank", "_blank");
    const res = await act(async () => {
      const target = await saveDraftFirst();
      return api.post(`/system/preview/${model.name}/${target}`, {});
    });
    setBusy(null);
    if (res && tab) tab.location.href = res.url ?? res.apiUrl;
    else tab?.close();
    if (res && isNew) onSaved();
    else if (res) load();
  };

  const status: string | undefined = model.drafts ? (isNew ? "draft" : row._status) : undefined;
  const pending = !!row._draft;
  const inReview = status === "in_review" || !!row._draft?.__review;

  return (
    <Modal isOpen onClose={onClose} size="4xl">
      <ModalHeader>
        <Text className="flex flex-wrap items-center gap-2">
          {model.singleton ? model.name : isNew ? `New ${model.name}` : `${model.name} #${id}`}
          {model.drafts && loaded && <StatusBadge row={isNew ? { _status: "draft" } : row} />}
        </Text>
      </ModalHeader>
      <ModalBody>
        {!loaded ? (
          <Loading />
        ) : (
          <Box className="flex flex-col gap-3">
            {viewOnly && <FormNote>You can view this record, not change it.</FormNote>}
            {blocked && (
              <FormNote tone="warning" className="flex flex-wrap items-center gap-3 text-warning">
                <Lock className="h-4 w-4 shrink-0" />
                <Text className="flex-1">
                  <Strong>{lock.holder}</Strong> is editing this record. Saving is off until they close it.
                </Text>
                <Button size="xs" variant="secondary" onClick={lock.takeOver}>
                  Take over
                </Button>
              </FormNote>
            )}
            {lock.tookOver && <FormNote className="border-border bg-white/[0.03] text-foreground-muted">You took over the editing lock: the other editor can no longer save.</FormNote>}
            {model.drafts && !isNew && row._publish_at && (
              <FormNote className="flex flex-wrap items-center gap-3">
                <CalendarClock className="h-4 w-4 shrink-0" />
                <Text className="flex-1">Goes live {fmtDate(row._publish_at)}{pending || status !== "published" ? ", with the changes saved by then" : ""}.</Text>
                {!viewOnly && <Button size="xs" variant="secondary" isLoading={busy === "unschedule"} onClick={() => run("unschedule", () => api.del(`/api/${model.name}/${id}/schedule`), "Schedule cancelled", false).then((r) => r && load())}>
                  Cancel schedule
                </Button>}
              </FormNote>
            )}
            {model.drafts && !isNew && status === "published" && pending && (
              <FormNote tone="warning" className="flex flex-wrap items-center gap-3">
                <Text className="flex-1">{row._draft.__review ? "These changes are waiting for review." : viewOnly ? "This record has unpublished changes, shown here. The live version is the published one." : "You are editing unpublished changes. The live version stays as it is until you publish."}</Text>
                {!viewOnly && <Button size="xs" variant="secondary" icon={<Undo2 className="h-3.5 w-3.5" />} isLoading={busy === "discard"} onClick={() => run("discard", () => api.del(`/api/${model.name}/${id}/draft`), "Changes discarded", false).then((r) => r && load())}>
                  Discard changes
                </Button>}
              </FormNote>
            )}
            <Tabs defaultValue="data" variant="enclosed">
              <TabsList>
                <TabsTrigger value="data">Data</TabsTrigger>
                {model.i18n.enabled && !isNew && (
                  <TabsTrigger value="i18n">
                    <Languages className="h-3.5 w-3.5" />
                    Translations
                  </TabsTrigger>
                )}
                {!isNew && (
                  <TabsTrigger value="comments">
                    <MessageSquare className="h-3.5 w-3.5" />
                    Comments
                  </TabsTrigger>
                )}
                {!isNew && model.revisions && may.whole && (
                  <TabsTrigger value="history">
                    <History className="h-3.5 w-3.5" />
                    History
                  </TabsTrigger>
                )}
              </TabsList>
              <TabsContent value="data" keepMounted>
                <Box className="grid gap-4 md:grid-cols-2" inert={viewOnly}>
                  {isNew && model.primaryKeyType === "TEXT" && <Input label={`${pk} (empty = UUID)`} value={values[pk] ?? ""} onChange={(v) => set(pk, v)} />}
                  {model.fields
                    .filter((f) => !(isNew && f.type === "virtual") && shown(f))
                    .map((f) => (
                      <Box key={f.name} className={may.readonly.includes(f.name) ? "contents [&>*]:opacity-60" : "contents"} inert={may.readonly.includes(f.name)}>
                        <FieldInput f={f} isNew={isNew} value={values[f.name]} onChange={(v) => set(f.name, v)} />
                      </Box>
                    ))}
                  {model.relations.filter((r) => r.type === "morphTo" || (mayRead(r.target) && !may.readonly.includes(r.foreignKey ?? ""))).map((r) =>
                    r.type === "belongsTo" ? (
                      <RelationSelect key={r.name} label={`${r.name} → ${r.target}${r.required ? " *" : ""}`} target={r.target!} value={values[r.foreignKey!]} onChange={(v) => set(r.foreignKey!, v)} />
                    ) : r.type === "manyToMany" ? (
                      <RelationSelect key={r.name} multiple label={`${r.name} ↔ ${r.target}`} target={r.target!} value={values[r.name]} onChange={(v) => set(r.name, v)} />
                    ) : r.type === "morphTo" ? (
                      <Box key={r.name} className="grid grid-cols-2 gap-3">
                        <Select label={`${r.name} · type`} options={[{ value: "", label: "—" }, ...(r.morphTypes ?? []).map((t) => ({ value: t, label: t }))]} value={values[`${r.name}_type`] ?? ""} onChange={(v) => set(`${r.name}_type`, v || null)} />
                        <Input label={`${r.name} · id`} value={values[`${r.name}_id`] ?? ""} onChange={(v) => set(`${r.name}_id`, v)} />
                      </Box>
                    ) : null,
                  )}
                </Box>
              </TabsContent>
              {model.i18n.enabled && !isNew && (
                <TabsContent value="i18n">
                  <Translations model={model} id={id} row={row} disabled={blocked || viewOnly} onSaved={refreshRow} />
                </TabsContent>
              )}
              {!isNew && (
                <TabsContent value="comments">
                  <Comments model={model.name} id={id} viewOnly={!canComment} />
                </TabsContent>
              )}
              {!isNew && (
                <TabsContent value="history">
                  <Revisions model={model} id={id} current={values} viewOnly={viewOnly} onRolledBack={onSaved} />
                </TabsContent>
              )}
            </Tabs>
          </Box>
        )}
      </ModalBody>
      <ModalFooter className="flex-wrap">
        <Box className="mr-auto flex gap-2">
          {!isNew && !model.singleton && may.delete && (
            <DeleteButton
              title="Delete this record?"
              question={model.softDelete ? "The record is moved to the trash and can be restored." : "Deletion is permanent (a snapshot stays in the history)."}
              buttonProps={{ variant: "danger", disabled: blocked }}
              onDelete={() => api.del(`/api/${model.name}/${id}`)}
              onDeleted={() => (toast("ok", "Record deleted"), onSaved())}
            >
              Delete
            </DeleteButton>
          )}
          {model.drafts && !viewOnly && may.whole && (
            <Button variant="ghost" icon={<Eye className="h-4 w-4" />} onClick={preview} isLoading={busy === "preview"} disabled={blocked || !loaded}>
              Preview
            </Button>
          )}
        </Box>
        <Button variant="secondary" onClick={onClose}>
          {model.drafts || viewOnly ? "Close" : "Cancel"}
        </Button>
        {viewOnly ? null : !model.drafts ? (
          <Button onClick={save} isLoading={busy === "save"} disabled={blocked || !loaded}>
            {isNew ? "Create" : "Save"}
          </Button>
        ) : (
          <>
            {!isNew && inReview && (
              <Button variant="secondary" icon={<Send className="h-4 w-4" />} onClick={() => setRequesting(true)} disabled={blocked}>
                Request changes
              </Button>
            )}
            {!isNew && status === "published" && !pending && (
              <Button variant="secondary" isLoading={busy === "unpublish"} onClick={() => run("unpublish", () => api.post(`/api/${model.name}/${id}/unpublish`, {}), "Unpublished: back to draft", false).then((r) => r && load())} disabled={blocked}>
                Unpublish
              </Button>
            )}
            <Button variant="secondary" icon={<CalendarClock className="h-4 w-4" />} onClick={() => setScheduling(true)} disabled={blocked || !loaded}>
              Schedule
            </Button>
            <Button variant="secondary" onClick={saveDraft} isLoading={busy === "draft"} disabled={blocked || !loaded}>
              Save draft
            </Button>
            <Button icon={<Check className="h-4 w-4" />} onClick={publish} isLoading={busy === "publish"} disabled={blocked || !loaded}>
              {inReview ? "Approve & publish" : status === "published" ? "Publish changes" : "Publish"}
            </Button>
          </>
        )}
      </ModalFooter>
      {scheduling && <ScheduleModal onClose={() => setScheduling(false)} onSchedule={(at) => (setScheduling(false), schedule(at))} current={row._publish_at} />}
      {requesting && (
        <RequestChangesModal
          onClose={() => setRequesting(false)}
          onSend={async (comment) => {
            setRequesting(false);
            await run("request", () => api.post(`/api/${model.name}/${id}/request-changes`, { comment }), "Sent back to the editor");
          }}
        />
      )}
    </Modal>
  );
}

/**
 * Editing lock: taken when the record opens, renewed every 20 s, released on close. If someone else
 * holds it the form is read-only until they leave or you take over.
 */
function useRecordLock(model: string, id: any) {
  const [state, setState] = useState<"idle" | "held" | "held-by-other">("idle");
  const [holder, setHolder] = useState<string>();
  const [tookOver, setTookOver] = useState(false);
  const acquire = async (force = false) => {
    try {
      const r = await api.post(`/system/locks/${model}/${encodeURIComponent(id)}`, { force });
      if (r.locked) {
        setState("held");
        if (r.tookOver) setTookOver(true);
      } else {
        setState("held-by-other");
        setHolder(r.holder?.email ?? "Someone");
      }
    } catch {
      /* lock service unavailable: the API still refuses conflicting writes */
    }
  };
  useEffect(() => {
    if (id === undefined) return;
    acquire();
    const timer = setInterval(() => acquire(), 20_000);
    const release = () => {
      const s = session.get();
      // keepalive: the release still goes out while the tab is closing or navigating away.
      fetch(apiUrl(`/system/locks/${model}/${encodeURIComponent(id)}`), { method: "DELETE", keepalive: true, headers: s ? { authorization: `Bearer ${s.accessToken}` } : {} }).catch(() => {});
    };
    window.addEventListener("pagehide", release);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", release);
      release();
    };
  }, [model, id]);
  return { state, holder, tookOver, takeOver: () => acquire(true) };
}

function ScheduleModal({ onClose, onSchedule, current }: { onClose: () => void; onSchedule: (at: string) => void; current?: string | null }) {
  const local = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  const [value, setValue] = useState(() => local(current ? new Date(current) : new Date(Date.now() + 3600_000)));
  const at = value ? new Date(value) : null;
  const future = !!at && at.getTime() > Date.now();
  return (
    <Modal isOpen onClose={onClose} size="md">
      <ModalHeader>Schedule publication</ModalHeader>
      <ModalBody>
        <Box className="flex flex-col gap-3">
          <Input type="datetime-local" label="Publish on" value={value} onChange={setValue} error={value && !future ? "Pick a time in the future" : undefined} />
          <Paragraph size="xs" isMuted>The form is saved as a draft now. At that time the record goes live with its latest saved changes (checked every 30 seconds).</Paragraph>
        </Box>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button icon={<CalendarClock className="h-4 w-4" />} disabled={!future} onClick={() => at && onSchedule(at.toISOString())}>
          Schedule
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function RequestChangesModal({ onClose, onSend }: { onClose: () => void; onSend: (comment: string) => void }) {
  const [text, setText] = useState("");
  return (
    <Modal isOpen onClose={onClose} size="md">
      <ModalHeader>Request changes</ModalHeader>
      <ModalBody>
        <Textarea rows={4} label="What needs to change" value={text} onChange={setText} autoFocus />
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button icon={<Send className="h-4 w-4" />} disabled={!text.trim()} onClick={() => onSend(text.trim())}>
          Send back
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function Comments({ model, id, viewOnly }: { model: string; id: any; viewOnly: boolean }) {
  const { data, reload } = useAsync(() => api.get<any[]>(`/system/comments/${model}/${encodeURIComponent(id)}`), [id]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const me = session.get()?.user.email;
  return (
    <Box className="flex flex-col gap-3">
      {!data ? (
        <Loading />
      ) : data.length === 0 ? (
        <Paragraph size="sm" isMuted>No comments yet.</Paragraph>
      ) : (
        data.map((c) => (
          <Card as="article" key={c.id} variant="inset" className={`px-3 py-2.5 ${c.kind === "review" ? "border-warning/30 bg-warning/5" : ""} ${c.resolved ? "opacity-55" : ""}`}>
            <Box className="flex flex-wrap items-center gap-2 text-xs text-foreground-muted">
              <Text weight="medium" className="text-foreground">{c.author}</Text>
              {c.kind === "review" && (
                <Badge variant="warning">review</Badge>
              )}
              <Time dateTime={c.created_at}>{fmtDate(c.created_at)}</Time>
              <Text className="ml-auto flex gap-1">
                {!viewOnly && <Button size="xs" variant="ghost" onClick={async () => (await act(() => api.patch(`/system/comments/${c.id}`, { resolved: !c.resolved }))) && reload()}>
                  {c.resolved ? "Reopen" : "Resolve"}
                </Button>}
                {c.author === me && !viewOnly && (
                  <DeleteButton question="Delete this comment?" buttonProps={{ size: "xs", "aria-label": "Delete comment", icon: <Trash2 className="h-3.5 w-3.5" /> }} onDelete={() => api.del(`/system/comments/${c.id}`)} onDeleted={reload} />
                )}
              </Text>
            </Box>
            <Paragraph size="sm" className="mt-1 whitespace-pre-wrap text-foreground">{c.body}</Paragraph>
          </Card>
        ))
      )}
      <Box className={viewOnly ? "hidden" : "flex flex-col gap-2"}>
        <Textarea rows={3} label="Add a comment" value={text} onChange={setText} placeholder="Notes for other editors…" />
        <Box>
          <Button
            size="sm"
            icon={<MessageSquare className="h-4 w-4" />}
            disabled={!text.trim()}
            isLoading={busy}
            onClick={async () => {
              setBusy(true);
              const ok = await act(() => api.post(`/system/comments/${model}/${encodeURIComponent(id)}`, { body: text.trim() }));
              setBusy(false);
              if (ok) {
                setText("");
                reload();
              }
            }}
          >
            Comment
          </Button>
        </Box>
      </Box>
    </Box>
  );
}

function Translations({ model, id, row, disabled, onSaved }: { model: ModelDef; id: any; row: Record<string, any>; disabled: boolean; onSaved: () => void }) {
  const locales = model.i18n.locales.filter((l) => l !== model.i18n.defaultLocale);
  const [locale, setLocale] = useState(locales[0] ?? "");
  const { data, reload } = useAsync(() => api.get(`/system/translations/${model.name}/${id}?draft=1`), [id, JSON.stringify(row._draft?.__translations ?? null)]);
  const [draft, setDraft] = useState<Record<string, any>>({});
  const act = useAction();
  useEffect(() => setDraft(data?.[locale] ?? {}), [data, locale]);
  // On a published record translations wait for publish, like every other change.
  const pending = model.drafts && (row._status === "published" || !!row._draft);
  const save = async () => {
    const values = { _translations: { [locale]: draft } };
    const ok = await act(
      () => (model.drafts ? api.post(`/api/${model.name}/${id}/draft`, values) : api.patch(`/api/${model.name}/${id}`, values)),
      pending ? "Translation saved as draft: publish to put it live" : "Translation saved",
    );
    if (ok) {
      reload();
      onSaved();
    }
  };
  const fields = model.fields.filter((f) => f.translatable);
  if (!fields.length) return <Paragraph size="sm" isMuted>No translatable fields: enable them in the schema.</Paragraph>;
  return (
    <Box className="flex flex-col gap-4">
      <Box className="flex items-center gap-2">
        <LocaleTabs locales={locales.map((l) => ({ code: l, label: l.toUpperCase(), translated: !!data?.[l] }))} value={locale} onChange={setLocale} />
        <Text size="xs" isMuted>Empty = falls back to {model.i18n.defaultLocale}</Text>
      </Box>
      {fields.map((f) =>
        f.type === "richtext" ? (
          // key includes the locale: switching language loads that translation into a fresh editor.
          <RichTextEditor key={`${f.name}:${locale}`} label={`${f.name} (${locale})`} value={draft[f.name] ?? null} onChange={(v) => setDraft((d) => ({ ...d, [f.name]: v }))} />
        ) : f.type === "json" ? (
          <JsonField key={`${f.name}:${locale}:${data ? "loaded" : "loading"}`} label={`${f.name} (${locale})`} value={draft[f.name] ?? null} rows={5} onChange={(v, ok) => ok && setDraft((d) => ({ ...d, [f.name]: v }))} />
        ) : (
          <Input key={f.name} as={f.type === "text" ? "textarea" : "input"} rows={3} label={`${f.name} (${locale})`} value={draft[f.name] ?? ""} onChange={(v) => setDraft((d) => ({ ...d, [f.name]: v }))} />
        ),
      )}
      <Box>
        <Button size="sm" onClick={save} disabled={disabled}>
          {pending ? "Save translation as draft" : "Save translation"}
        </Button>
      </Box>
    </Box>
  );
}

function Revisions({ model, id, current, viewOnly, onRolledBack }: { model: ModelDef; id: any; current: Record<string, any>; viewOnly: boolean; onRolledBack: () => void }) {
  const { data } = useAsync(() => api.get(`/system/revisions/${model.name}/${id}`), [id]);
  const [open, setOpen] = useState<number | null>(null);
  const act = useAction();
  if (!data) return <Loading />;
  if (!data.length) return <Paragraph size="sm" isMuted>No revisions.</Paragraph>;
  return (
    <Box className="flex flex-col gap-2">
      {data.map((rev: any) => {
        const snap = rev.snapshot ?? {};
        const keys = [...new Set([...Object.keys(snap), ...Object.keys(current)])].filter((k) => !["updated_at", "created_at", "_locale"].includes(k) && !model.fields.some((f) => f.name === k && (f.type === "virtual" || f.type === "password")) && typeof current[k] !== "object");
        const changed = keys.filter((k) => JSON.stringify(snap[k] ?? null) !== JSON.stringify(current[k] ?? null));
        return (
          <Accordion
            key={rev.id}
            isOpen={open === rev.id}
            onToggle={(on) => setOpen(on ? rev.id : null)}
            icon={<></>}
            classNames={{ root: "rounded-control border border-border bg-white/[0.02]", trigger: "px-3 py-2 text-sm font-normal", content: "border-t border-border p-3" }}
            title={
              <Box className="flex items-center gap-3">
              <Badge variant={rev.action === "update" ? "primary" : "neutral"}>
                {rev.action}
              </Badge>
              <Text className="flex-1">{fmtDate(rev.created_at)}</Text>
              <Text size="xs" isMuted>{rev.actor}</Text>
              <Text size="xs" isMuted>{changed.length} diff</Text>
              </Box>
            }
          >
                {changed.length === 0 ? (
                  <Paragraph size="sm" isMuted>Identical to the current state.</Paragraph>
                ) : (
                  <Table density="compact" className="font-mono text-[12.5px]">
                    <TableHead>
                      <TableRow className="text-foreground-muted">
                        <TableHeaderCell className="font-normal">field</TableHeaderCell>
                        <TableHeaderCell className="font-normal">snapshot</TableHeaderCell>
                        <TableHeaderCell className="font-normal">current</TableHeaderCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {changed.map((k) => (
                        <TableRow key={k} className="align-top">
                          <TableCell className="text-foreground-muted">{k}</TableCell>
                          <TableCell><Del className="text-danger decoration-danger/40">{preview(snap[k], 80)}</Del></TableCell>
                          <TableCell><Ins className="text-success no-underline">{preview(current[k], 80)}</Ins></TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                )}
                {rev.snapshot && !viewOnly && (
                  <Box className="mt-3">
                    <Button size="xs" variant="secondary" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.post(`/system/revisions/${rev.id}/rollback`), "Rolled back")) && onRolledBack()}>
                      Roll back to this version
                    </Button>
                  </Box>
                )}
          </Accordion>
        );
      })}
    </Box>
  );
}

/* ------------------------------------------------------------------ import */

function ImportModal({ model, onClose, onDone }: { model: ModelDef; onClose: () => void; onDone: () => void }) {
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [content, setContent] = useState("");
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const act = useAction();
  const targets = [
    ...model.fields.filter((f) => f.type !== "virtual").map((f) => f.name),
    ...model.relations.filter((r) => r.type === "belongsTo").map((r) => r.foreignKey!),
  ];
  const sourceCols = useMemo(() => {
    try {
      if (format === "json") {
        const arr = JSON.parse(content);
        return Object.keys((Array.isArray(arr) ? arr[0] : arr?.data?.[0]) ?? {});
      }
      const first = content.split(/\r?\n/)[0] ?? "";
      const sep = (first.match(/;/g)?.length ?? 0) > (first.match(/,/g)?.length ?? 0) ? ";" : ",";
      return first.split(sep).map((s) => s.replace(/^"|"$/g, "").trim()).filter(Boolean);
    } catch {
      return [];
    }
  }, [content, format]);
  useEffect(() => setMapping(Object.fromEntries(sourceCols.map((c) => [c, targets.includes(c) ? c : ""]))), [sourceCols.join("|")]);

  return (
    <Modal isOpen onClose={onClose} size="4xl">
      <ModalHeader>Import into {model.name}</ModalHeader>
      <ModalBody>
        <Box className="flex flex-col gap-4">
          <Box className="flex items-center gap-3">
            <Box className="w-32"><Select size="sm" value={format} onChange={(v) => setFormat(v as any)} options={[{ value: "csv", label: "CSV" }, { value: "json", label: "JSON" }]} /></Box>
            <FileButton
              variant="text"
              size="text"
              className="text-sm text-accent hover:text-accent"
              accept=".csv,.json,text/csv,application/json"
              onPick={async ([file]) => {
                setFormat(file.name.endsWith(".json") ? "json" : "csv");
                setContent(await file.text());
              }}
            >
              Upload file…
            </FileButton>
          </Box>
          <CodeArea value={content} onChange={setContent} rows={8} placeholder={format === "csv" ? "title,status\nHello,draft" : '[{ "title": "Hello" }]'} />
          {sourceCols.length > 0 && (
            <Fieldset legend="Field mapping">
              <Box className="grid gap-2 sm:grid-cols-2">
                {sourceCols.map((c) => (
                  <Box key={c} className="flex items-center gap-2">
                    <Code isTruncated size="xs" isMuted className="w-32">{c}</Code>
                    <Text isMuted>→</Text>
                    <Box className="flex-1">
                      <Select size="sm" value={mapping[c] ?? ""} onChange={(v) => setMapping((m) => ({ ...m, [c]: v }))} options={[{ value: "", label: "ignore" }, ...targets.map((t) => ({ value: t, label: t }))]} />
                    </Box>
                  </Box>
                ))}
              </Box>
            </Fieldset>
          )}
          <Code isBlock className="max-h-24">Transactional import: validation, hooks, revisions and webhooks run as for single creates. Any error rolls back everything.</Code>
        </Box>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button
          disabled={!content.trim()}
          onClick={async () => {
            const r = await act(() => api.post(`/system/data/${model.name}/import`, { format, content, mapping }));
            if (r) {
              act(async () => r, `${r.imported} record(s) imported`);
              onDone();
            }
          }}
        >
          Import
        </Button>
      </ModalFooter>
    </Modal>
  );
}
