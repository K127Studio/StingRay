import { useEffect, useMemo, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Card, CardContent, Input, Select, Switch } from "@dem-ui/core/base";
import { ConfirmModal, DataTable, Modal, ModalBody, ModalFooter, ModalHeader, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { ArchiveRestore, CalendarClock, Check, ChevronLeft, ChevronRight, Download, Eye, Filter, History, Languages, Lock, MessageSquare, Plus, RotateCcw, Search, Send, Table2, Trash2, Undo2, Upload } from "lucide-react";
import { useSchema } from "../App";
import { api, download, session, type FieldCondition, type FieldDef, type ModelDef } from "../lib/api";
import { RichTextEditor } from "../components/RichTextEditor";
import { RouterLink } from "../lib/router";
import { Code, CodeArea, Empty, fmtDate, preview, useAction, useAsync } from "../lib/ui";

export function ContentIndex() {
  const { models } = useSchema();
  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Content" subtitle="Browse, filter, create and edit the records of every table" />
      {models.length === 0 ? (
        <Empty icon={Table2} title="No models yet">
          Create a model in the <RouterLink href="/schema" className="text-accent">schema builder</RouterLink>.
        </Empty>
      ) : (
        <div className="grid auto-rows-fr gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {models.map((m) => (
            <RouterLink key={m.name} href={`/content/${m.name}`} className="block h-full">
              {/* h-full + flex column: every card in a row has the same height, the feature row sits at the bottom. */}
              <Card interactive className="h-full">
                <CardContent className="flex h-full flex-col gap-4">
                  <div className="flex items-start gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-border bg-foreground/5">
                      <Table2 className="h-4 w-4 text-foreground-muted" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-display text-lg leading-tight font-semibold text-foreground">{m.name}</div>
                      <div className="mt-0.5 truncate font-mono text-xs text-foreground-muted">{m.description || `table ${m.table} · pk ${m.primaryKey}`}</div>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      [m.fields.length, m.fields.length === 1 ? "field" : "fields"],
                      [m.relations.length, m.relations.length === 1 ? "relation" : "relations"],
                    ].map(([n, label]) => (
                      <div key={label as string} className="px-3 py-2 flex flex-col items-center">
                        <div className="font-display text-lg leading-none font-semibold text-foreground">{n}</div>
                        <div className="mt-1 text-md text-foreground-muted">{label}</div>
                      </div>
                    ))}
                  </div>
                  <div className="mt-auto flex min-h-6 flex-wrap items-center gap-1.5">
                    {m.cache.enabled && <Badge size="sm" variant="primary">cache {m.cache.ttl}s</Badge>}
                    {m.softDelete && <Badge size="sm">soft delete</Badge>}
                    {m.i18n.enabled && <Badge size="sm">i18n</Badge>}
                    {m.singleton && <Badge size="sm" variant="primary">singleton</Badge>}
                    {m.drafts && <Badge size="sm">{m.workflow?.enabled ? "drafts · approval" : "drafts"}</Badge>}
                    {m.search?.enabled && <Badge size="sm">search</Badge>}
                    {m.introspected && <Badge size="sm" variant="warning">introspected</Badge>}
                    {!m.cache.enabled && !m.softDelete && !m.i18n.enabled && !m.introspected && !m.singleton && !m.drafts && !m.search?.enabled && <span className="text-xs text-foreground-muted">Standard table</span>}
                  </div>
                </CardContent>
              </Card>
            </RouterLink>
          ))}
        </div>
      )}
    </div>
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
    <span className="flex flex-wrap items-center gap-1">
      <Badge size="sm" variant={st.variant}>
        {st.label}
      </Badge>
      {row._publish_at && (
        <Badge size="sm" variant="primary" title={`Publishes ${fmtDate(row._publish_at)}`}>
          scheduled
        </Badge>
      )}
      {row._status === "published" && row._draft && (
        <Badge size="sm" variant="warning">
          {row._draft.__review ? "changes in review" : "unpublished changes"}
        </Badge>
      )}
    </span>
  );
}

const labelField = (m: ModelDef) => m.fields.find((f) => ["string", "text"].includes(f.type) && f.type !== ("virtual" as any))?.name ?? m.primaryKey;

export function ContentPage({ model: name }: { model: string }) {
  const { models } = useSchema();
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
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [status, setStatus] = useState("");
  const act = useAction();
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
      setEditing(data.data?.[0] ?? {});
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

  if (!model) return <div className="text-foreground-muted">Model not found.</div>;

  const visible = [
    ...model.fields.filter((f) => f.type !== "json" && f.type !== "component" && f.type !== "text").slice(0, 6),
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
          <Badge size="sm" variant={row[f.name] ? "success" : "neutral"}>
            {row[f.name] ? "yes" : "no"}
          </Badge>
        ) : f.type === "enum" ? (
          row[f.name] ? <Badge size="sm">{row[f.name]}</Badge> : "—"
        ) : f.type === "datetime" ? (
          fmtDate(row[f.name])
        ) : f.type === "richtext" ? (
          <span className="block max-w-[280px] truncate">{richPlain(row[f.name]) || "—"}</span>
        ) : (
          <span className="block max-w-[280px] truncate">{preview(row[f.name])}</span>
        ),
    })),
    ...(model.drafts ? [{ key: "_status", header: "status", sortable: true, render: (r: any) => <StatusBadge row={r} /> }] : []),
    ...(model.timestamps ? [{ key: "updated_at", header: "updated", sortable: true, render: (r: any) => <span className="text-foreground-muted">{fmtDate(r.updated_at)}</span> }] : []),
  ];
  const total: number | undefined = data?.meta?.total;
  const pages = total === undefined ? undefined : Math.max(Math.ceil(total / limit), 1);
  const sizes = [...new Set([10, 20, 50, 100, 200].filter((n) => n <= (eff?.maxLimit ?? 200)).concat(eff && eff.maxLimit < 200 ? [eff.maxLimit] : []))].sort((a, b) => a - b);
  const countLabel = total === undefined ? "count off" : `${total} ${total === 1 ? "record" : "records"}`;

  return (
    <div className="flex flex-col gap-5">
      <TabHeading title={model.name} subtitle={`${countLabel}${trash ? " in trash" : ""}${cursorMode ? " · cursor pagination" : ""} · POST /api/${model.name}/query${data?.meta?.cached ? " · from cache" : ""}`}>
        <Button variant="secondary" size="sm" icon={<Upload className="h-4 w-4" />} onClick={() => setImporting(true)}>
          Import
        </Button>
        <Button variant="secondary" size="sm" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download(`/system/data/${name}/export?format=csv`, `${name}.csv`))}>
          CSV
        </Button>
        <Button variant="secondary" size="sm" icon={<Download className="h-4 w-4" />} onClick={() => act(() => download(`/system/data/${name}/export?format=json`, `${name}.json`))}>
          JSON
        </Button>
        {!trash && !(model.singleton && (data?.data?.length ?? 0) > 0) && (
          <Button size="sm" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing({})}>
            New
          </Button>
        )}
      </TabHeading>

      <div className="flex flex-wrap items-center gap-3">
        <div className="w-full sm:w-72">
          <Input size="sm" leftIcon={<Search className="h-4 w-4" />} placeholder={fts ? "Full-text search…" : "Search text fields…"} value={search} onChange={setSearch} />
        </div>
        {model.drafts && (
          <div className="w-40">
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
          </div>
        )}
        <Button size="sm" variant={showFilter ? "accent" : "outline"} icon={<Filter className="h-4 w-4" />} onClick={() => setShowFilter((s) => !s)}>
          Advanced filter
        </Button>
        {model.softDelete && <Switch size="sm" checked={trash} onChange={setTrash} label="Trash" />}
        {selected.length > 0 && !trash && (
          <Button size="sm" variant="danger" icon={<Trash2 className="h-4 w-4" />} onClick={() => setConfirmBulk(true)}>
            Delete {selected.length}
          </Button>
        )}
      </div>
      {showFilter && (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_320px]">
          <CodeArea value={whereText} onChange={setWhereText} rows={5} placeholder='{ "status": { "_eq": "published" } }' />
          <div className="text-xs leading-relaxed text-foreground-muted">
            Operators: <code>_eq _neq _gt _gte _lt _lte _in _nin _contains _startsWith _endsWith _null _between</code>. Combinators <code>_and _or _not</code>. Relation filters:{" "}
            <code>{`{ "author": { "name": { "_eq": "Ada" } } }`}</code>
          </div>
        </div>
      )}

      {error && <div className="rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">{error}</div>}

      <DataTable
        data={data?.data ?? []}
        columns={columns as any}
        keyExtractor={(r: any) => String(r[pk])}
        isLoading={loading && !data}
        density="compact"
        selectedIds={trash ? undefined : selected}
        onSelectionChange={setSelected}
        sortKey={sort.key}
        sortDirection={sort.dir}
        onSortChange={(key, dir) => setSort({ key, dir })}
        onRowClick={(r: any) => !trash && setEditing(r)}
        emptyState={<div className="py-10 text-center text-sm text-foreground-muted">{trash ? "Trash is empty." : "No records."}</div>}
        rowActions={
          trash
            ? (r: any) => (
                <div className="flex gap-1">
                  <Button size="xs" variant="ghost" icon={<ArchiveRestore className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.post(`/system/trash/${name}/${r[pk]}/restore`), "Restored")) && reload()}>
                    Restore
                  </Button>
                  <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.del(`/system/trash/${name}/${r[pk]}`), "Permanently deleted")) && reload()}>
                    Delete
                  </Button>
                </div>
              )
            : undefined
        }
      />

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-foreground-muted">
        <div className="flex items-center gap-3">
          <span>{pages === undefined ? `Page ${page + 1}` : `Page ${page + 1} of ${pages}`}</span>
          <div className="w-28">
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
          </div>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" disabled={page === 0} icon={<ChevronLeft className="h-4 w-4" />} onClick={() => setPage((p) => p - 1)}>
            Prev
          </Button>
          <Button size="sm" variant="outline" disabled={!data?.meta?.hasMore} icon={<ChevronRight className="h-4 w-4" />} iconPosition="right" onClick={() => setPage((p) => p + 1)}>
            Next
          </Button>
        </div>
      </div>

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
      <ConfirmModal
        isOpen={confirmBulk}
        onClose={() => setConfirmBulk(false)}
        tone="danger"
        title="Bulk delete"
        question={`Delete ${selected.length} record(s) in a single transaction?`}
        detail={model.softDelete ? "They will be moved to the trash." : "This cannot be undone."}
        confirmLabel="Delete"
        onConfirm={async () => {
          await act(() => api.post(`/api/${name}/bulkDelete`, { ids: selected }), `${selected.length} record(s) deleted`);
          setConfirmBulk(false);
          setSelected([]);
          reload();
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ record editor */

function useOptions(target?: string) {
  const { models } = useSchema();
  const tm = models.find((m) => m.name === target);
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
    <div className="flex items-end gap-3">
      {current?.mime?.startsWith("image/") && <img src={`${current.url}?w=96&h=96&fit=cover&format=webp`} className="h-11 w-11 shrink-0 rounded-control border border-border object-cover" alt={current.alt ?? ""} />}
      {(folders?.length ?? 0) > 0 && (
        <div className="w-40 shrink-0">
          <Select label="Folder" value={shownFolder} onChange={setFolder} options={folderOptions} />
        </div>
      )}
      <div className="min-w-0 flex-1">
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
      </div>
    </div>
  );
}

function FieldInput({ f, value, onChange }: { f: FieldDef; value: any; onChange: (v: any) => void }) {
  const label = `${f.name}${f.required ? " *" : ""}`;
  switch (f.type) {
    case "boolean":
      return <Switch checked={!!value} onChange={onChange} label={f.name} />;
    case "integer":
    case "float":
      return <Input label={label} type="number" step={f.type === "float" ? "any" : "1"} value={value == null ? "" : String(value)} onChange={(v) => onChange(v === "" ? null : Number(v))} />;
    case "text":
      return <Input as="textarea" rows={4} label={label} value={value ?? ""} onChange={onChange} />;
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
      return <JsonField label={`${label}${f.type === "component" ? ` · component ${f.component}${f.repeatable ? "[]" : ""}` : ""}`} value={value} onChange={onChange} />;
    case "virtual":
      return <Input label={`${f.name} (computed)`} value={preview(value, 200)} disabled />;
    default:
      return <Input label={label} value={value ?? ""} onChange={onChange} />;
  }
}

function JsonField({ label, value, onChange }: { label: string; value: any; onChange: (v: any) => void }) {
  const [text, setText] = useState(() => (value == null ? "" : JSON.stringify(value, null, 2)));
  const [err, setErr] = useState<string>();
  return (
    <div className="flex flex-col gap-1.5 md:col-span-2">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <CodeArea
        value={text}
        rows={5}
        onChange={(t) => {
          setText(t);
          if (!t.trim()) {
            setErr(undefined);
            return onChange(null);
          }
          try {
            onChange(JSON.parse(t));
            setErr(undefined);
          } catch {
            setErr("Invalid JSON");
          }
        }}
      />
      {err && <span className="text-xs text-danger">{err}</span>}
    </div>
  );
}

function RecordModal({ model, record, onClose, onSaved }: { model: ModelDef; record: Record<string, any>; onClose: () => void; onSaved: () => void }) {
  const pk = model.primaryKey;
  const isNew = record[pk] === undefined;
  const id = record[pk];
  const act = useAction();
  const [values, setValues] = useState<Record<string, any>>({});
  // The live row as stored (status, schedule, pending draft), for the publishing controls.
  const [row, setRow] = useState<Record<string, any>>(record);
  const [loaded, setLoaded] = useState(isNew);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [scheduling, setScheduling] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const m2m = model.relations.filter((r) => r.type === "manyToMany");
  const { models } = useSchema();
  const pkOf = (name?: string) => models.find((x) => x.name === name)?.primaryKey ?? "id";
  const lock = useRecordLock(model.name, isNew ? undefined : id);
  const blocked = !isNew && lock.state === "held-by-other";

  const load = async () => {
    const include = Object.fromEntries(m2m.map((r) => [r.name, true]));
    const r = await api.post(`/api/${model.name}/query`, { where: { [pk]: id }, include, limit: 1 });
    const live = r.data[0] ?? record;
    const v: Record<string, any> = { ...live };
    for (const rel of m2m) v[rel.name] = (live[rel.name] ?? []).map((x: any) => x[pkOf(rel.target)]);
    // A published record with pending changes: edit the pending version.
    if (model.drafts && live._draft) {
      const { __links, __review, ...cols } = live._draft;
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

  const set = (k: string, v: any) => setValues((x) => ({ ...x, [k]: v }));
  const shown = (f: FieldDef) => conditionMet(f.condition, values);

  const payload = () => {
    const out: Record<string, any> = {};
    for (const f of model.fields) if (f.type !== "virtual" && f.name in values && (shown(f) || values[f.name] === null)) out[f.name] = values[f.name];
    for (const r of model.relations) {
      if (r.type === "belongsTo" && r.foreignKey! in values) out[r.foreignKey!] = values[r.foreignKey!];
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
        <span className="flex flex-wrap items-center gap-2">
          {model.singleton ? model.name : isNew ? `New ${model.name}` : `${model.name} #${id}`}
          {model.drafts && loaded && <StatusBadge row={isNew ? { _status: "draft" } : row} />}
        </span>
      </ModalHeader>
      <ModalBody>
        {!loaded ? (
          <div className="text-foreground-muted">Loading…</div>
        ) : (
          <div className="flex flex-col gap-3">
            {blocked && (
              <div className="flex flex-wrap items-center gap-3 rounded-control border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning">
                <Lock className="h-4 w-4 shrink-0" />
                <span className="flex-1">
                  <strong>{lock.holder}</strong> is editing this record. Saving is off until they close it.
                </span>
                <Button size="xs" variant="secondary" onClick={lock.takeOver}>
                  Take over
                </Button>
              </div>
            )}
            {lock.tookOver && <div className="rounded-control border border-border bg-white/[0.03] px-3 py-2 text-sm text-foreground-muted">You took over the editing lock: the other editor can no longer save.</div>}
            {model.drafts && !isNew && row._publish_at && (
              <div className="flex flex-wrap items-center gap-3 rounded-control border border-accent/40 bg-accent/10 px-3 py-2 text-sm text-foreground">
                <CalendarClock className="h-4 w-4 shrink-0" />
                <span className="flex-1">Goes live {fmtDate(row._publish_at)}{pending || status !== "published" ? ", with the changes saved by then" : ""}.</span>
                <Button size="xs" variant="secondary" isLoading={busy === "unschedule"} onClick={() => run("unschedule", () => api.del(`/api/${model.name}/${id}/schedule`), "Schedule cancelled", false).then((r) => r && load())}>
                  Cancel schedule
                </Button>
              </div>
            )}
            {model.drafts && !isNew && status === "published" && pending && (
              <div className="flex flex-wrap items-center gap-3 rounded-control border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground">
                <span className="flex-1">{row._draft.__review ? "These changes are waiting for review." : "You are editing unpublished changes. The live version stays as it is until you publish."}</span>
                <Button size="xs" variant="secondary" icon={<Undo2 className="h-3.5 w-3.5" />} isLoading={busy === "discard"} onClick={() => run("discard", () => api.del(`/api/${model.name}/${id}/draft`), "Changes discarded", false).then((r) => r && load())}>
                  Discard changes
                </Button>
              </div>
            )}
            <Tabs defaultValue="data" variant="enclosed">
              <TabsList>
                <TabsTrigger value="data">Data</TabsTrigger>
                {model.i18n.enabled && !isNew && (
                  <TabsTrigger value="i18n">
                    <span className="flex items-center gap-1.5">
                      <Languages className="h-3.5 w-3.5" />
                      Translations
                    </span>
                  </TabsTrigger>
                )}
                {!isNew && (
                  <TabsTrigger value="comments">
                    <span className="flex items-center gap-1.5">
                      <MessageSquare className="h-3.5 w-3.5" />
                      Comments
                    </span>
                  </TabsTrigger>
                )}
                {!isNew && model.revisions && (
                  <TabsTrigger value="history">
                    <span className="flex items-center gap-1.5">
                      <History className="h-3.5 w-3.5" />
                      History
                    </span>
                  </TabsTrigger>
                )}
              </TabsList>
              <TabsContent value="data" keepMounted>
                <div className="grid gap-4 pt-4 md:grid-cols-2">
                  {isNew && model.primaryKeyType === "TEXT" && <Input label={`${pk} (empty = UUID)`} value={values[pk] ?? ""} onChange={(v) => set(pk, v)} />}
                  {model.fields
                    .filter((f) => !(isNew && f.type === "virtual") && shown(f))
                    .map((f) => (
                      <FieldInput key={f.name} f={f} value={values[f.name]} onChange={(v) => set(f.name, v)} />
                    ))}
                  {model.relations.map((r) =>
                    r.type === "belongsTo" ? (
                      <RelationSelect key={r.name} label={`${r.name} → ${r.target}${r.required ? " *" : ""}`} target={r.target!} value={values[r.foreignKey!]} onChange={(v) => set(r.foreignKey!, v)} />
                    ) : r.type === "manyToMany" ? (
                      <RelationSelect key={r.name} multiple label={`${r.name} ↔ ${r.target}`} target={r.target!} value={values[r.name]} onChange={(v) => set(r.name, v)} />
                    ) : r.type === "morphTo" ? (
                      <div key={r.name} className="grid grid-cols-2 gap-3">
                        <Select label={`${r.name} · type`} options={[{ value: "", label: "—" }, ...(r.morphTypes ?? []).map((t) => ({ value: t, label: t }))]} value={values[`${r.name}_type`] ?? ""} onChange={(v) => set(`${r.name}_type`, v || null)} />
                        <Input label={`${r.name} · id`} value={values[`${r.name}_id`] ?? ""} onChange={(v) => set(`${r.name}_id`, v)} />
                      </div>
                    ) : null,
                  )}
                </div>
              </TabsContent>
              {model.i18n.enabled && !isNew && (
                <TabsContent value="i18n">
                  <Translations model={model} id={id} />
                </TabsContent>
              )}
              {!isNew && (
                <TabsContent value="comments">
                  <Comments model={model.name} id={id} />
                </TabsContent>
              )}
              {!isNew && (
                <TabsContent value="history">
                  <Revisions model={model} id={id} current={values} onRolledBack={onSaved} />
                </TabsContent>
              )}
            </Tabs>
          </div>
        )}
      </ModalBody>
      <ModalFooter className="flex-wrap [&_button]:whitespace-nowrap">
        <div className="mr-auto flex gap-2">
          {!isNew && !model.singleton && (
            <Button variant="danger" icon={<Trash2 className="h-4 w-4" />} onClick={() => setConfirmDelete(true)} disabled={blocked}>
              Delete
            </Button>
          )}
          {model.drafts && (
            <Button variant="ghost" icon={<Eye className="h-4 w-4" />} onClick={preview} isLoading={busy === "preview"} disabled={blocked || !loaded}>
              Preview
            </Button>
          )}
        </div>
        <Button variant="secondary" onClick={onClose}>
          {model.drafts ? "Close" : "Cancel"}
        </Button>
        {!model.drafts ? (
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
      <ConfirmModal
        isOpen={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        tone="danger"
        title="Delete this record?"
        question={model.softDelete ? "The record is moved to the trash and can be restored." : "Deletion is permanent (a snapshot stays in the history)."}
        confirmLabel="Delete"
        onConfirm={async () => {
          const ok = await act(() => api.del(`/api/${model.name}/${id}`), "Record deleted");
          setConfirmDelete(false);
          if (ok) onSaved();
        }}
      />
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
      fetch(`${location.origin}/system/locks/${model}/${encodeURIComponent(id)}`, { method: "DELETE", keepalive: true, headers: s ? { authorization: `Bearer ${s.accessToken}` } : {} }).catch(() => {});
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
        <div className="flex flex-col gap-3">
          <Input type="datetime-local" label="Publish on" value={value} onChange={setValue} error={value && !future ? "Pick a time in the future" : undefined} />
          <div className="text-xs text-foreground-muted">The form is saved as a draft now. At that time the record goes live with its latest saved changes (checked every 30 seconds).</div>
        </div>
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
        <Input as="textarea" rows={4} label="What needs to change" value={text} onChange={setText} autoFocus />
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

function Comments({ model, id }: { model: string; id: any }) {
  const { data, reload } = useAsync(() => api.get<any[]>(`/system/comments/${model}/${encodeURIComponent(id)}`), [id]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const act = useAction();
  const me = session.get()?.user.email;
  return (
    <div className="flex flex-col gap-3 pt-4">
      {!data ? (
        <div className="text-foreground-muted">Loading…</div>
      ) : data.length === 0 ? (
        <div className="text-sm text-foreground-muted">No comments yet.</div>
      ) : (
        data.map((c) => (
          <div key={c.id} className={`rounded-control border px-3 py-2.5 ${c.kind === "review" ? "border-warning/30 bg-warning/5" : "border-border bg-white/[0.02]"} ${c.resolved ? "opacity-55" : ""}`}>
            <div className="flex flex-wrap items-center gap-2 text-xs text-foreground-muted">
              <span className="font-medium text-foreground">{c.author}</span>
              {c.kind === "review" && (
                <Badge size="sm" variant="warning">
                  review
                </Badge>
              )}
              <span>{fmtDate(c.created_at)}</span>
              <span className="ml-auto flex gap-1">
                <Button size="xs" variant="ghost" onClick={async () => (await act(() => api.patch(`/system/comments/${c.id}`, { resolved: !c.resolved }))) && reload()}>
                  {c.resolved ? "Reopen" : "Resolve"}
                </Button>
                {c.author === me && (
                  <Button size="xs" variant="ghost" aria-label="Delete comment" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.del(`/system/comments/${c.id}`))) && reload()} />
                )}
              </span>
            </div>
            <div className="mt-1 whitespace-pre-wrap text-sm text-foreground">{c.body}</div>
          </div>
        ))
      )}
      <div className="flex flex-col gap-2">
        <Input as="textarea" rows={3} label="Add a comment" value={text} onChange={setText} placeholder="Notes for other editors…" />
        <div>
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
        </div>
      </div>
    </div>
  );
}

function Translations({ model, id }: { model: ModelDef; id: any }) {
  const locales = model.i18n.locales.filter((l) => l !== model.i18n.defaultLocale);
  const [locale, setLocale] = useState(locales[0] ?? "");
  const { data, reload } = useAsync(() => api.get(`/system/translations/${model.name}/${id}`), [id]);
  const [draft, setDraft] = useState<Record<string, any>>({});
  const act = useAction();
  useEffect(() => setDraft(data?.[locale] ?? {}), [data, locale]);
  const fields = model.fields.filter((f) => f.translatable);
  if (!fields.length) return <div className="pt-4 text-sm text-foreground-muted">No translatable fields: enable them in the schema.</div>;
  return (
    <div className="flex flex-col gap-4 pt-4">
      <div className="flex items-center gap-2">
        {locales.map((l) => (
          <Button key={l} size="sm" variant={l === locale ? "primary" : "outline"} onClick={() => setLocale(l)}>
            {l.toUpperCase()}
            {data?.[l] ? " ✓" : ""}
          </Button>
        ))}
        <span className="text-xs text-foreground-muted">Empty = falls back to {model.i18n.defaultLocale}</span>
      </div>
      {fields.map((f) =>
        f.type === "richtext" ? (
          // key includes the locale: switching language loads that translation into a fresh editor.
          <RichTextEditor key={`${f.name}:${locale}`} label={`${f.name} (${locale})`} value={draft[f.name] ?? null} onChange={(v) => setDraft((d) => ({ ...d, [f.name]: v }))} />
        ) : f.type === "json" ? (
          <JsonField key={`${f.name}:${locale}:${data ? "loaded" : "loading"}`} label={`${f.name} (${locale})`} value={draft[f.name] ?? null} onChange={(v) => setDraft((d) => ({ ...d, [f.name]: v }))} />
        ) : (
          <Input key={f.name} as={f.type === "text" ? "textarea" : "input"} rows={3} label={`${f.name} (${locale})`} value={draft[f.name] ?? ""} onChange={(v) => setDraft((d) => ({ ...d, [f.name]: v }))} />
        ),
      )}
      <div>
        <Button size="sm" onClick={async () => (await act(() => api.patch(`/api/${model.name}/${id}`, { _translations: { [locale]: draft } }), "Translation saved")) && reload()}>
          Save translation
        </Button>
      </div>
    </div>
  );
}

function Revisions({ model, id, current, onRolledBack }: { model: ModelDef; id: any; current: Record<string, any>; onRolledBack: () => void }) {
  const { data } = useAsync(() => api.get(`/system/revisions/${model.name}/${id}`), [id]);
  const [open, setOpen] = useState<number | null>(null);
  const act = useAction();
  if (!data) return <div className="pt-4 text-foreground-muted">Loading…</div>;
  if (!data.length) return <div className="pt-4 text-sm text-foreground-muted">No revisions.</div>;
  return (
    <div className="flex flex-col gap-2 pt-4">
      {data.map((rev: any) => {
        const snap = rev.snapshot ?? {};
        const keys = [...new Set([...Object.keys(snap), ...Object.keys(current)])].filter((k) => !["updated_at", "created_at", "_locale"].includes(k) && !model.fields.some((f) => f.name === k && f.type === "virtual") && typeof current[k] !== "object");
        const changed = keys.filter((k) => JSON.stringify(snap[k] ?? null) !== JSON.stringify(current[k] ?? null));
        return (
          <div key={rev.id} className="rounded-control border border-border bg-white/[0.02]">
            <button className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm" onClick={() => setOpen(open === rev.id ? null : rev.id)}>
              <Badge size="sm" variant={rev.action === "update" ? "primary" : "neutral"}>
                {rev.action}
              </Badge>
              <span className="flex-1 text-foreground">{fmtDate(rev.created_at)}</span>
              <span className="text-xs text-foreground-muted">{rev.actor}</span>
              <span className="text-xs text-foreground-muted">{changed.length} diff</span>
            </button>
            {open === rev.id && (
              <div className="border-t border-border px-3 py-3">
                {changed.length === 0 ? (
                  <div className="text-sm text-foreground-muted">Identical to the current state.</div>
                ) : (
                  <table className="sr-code w-full">
                    <thead>
                      <tr className="text-left text-foreground-muted">
                        <th className="pb-1 font-normal">field</th>
                        <th className="pb-1 font-normal">snapshot</th>
                        <th className="pb-1 font-normal">current</th>
                      </tr>
                    </thead>
                    <tbody>
                      {changed.map((k) => (
                        <tr key={k} className="align-top">
                          <td className="py-0.5 pr-3 text-foreground-muted">{k}</td>
                          <td className="py-0.5 pr-3 text-danger line-through decoration-danger/40">{preview(snap[k], 80)}</td>
                          <td className="py-0.5 text-success">{preview(current[k], 80)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {rev.snapshot && (
                  <div className="mt-3">
                    <Button size="xs" variant="secondary" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.post(`/system/revisions/${rev.id}/rollback`), "Rolled back")) && onRolledBack()}>
                      Roll back to this version
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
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
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-3">
            <div className="w-32"><Select size="sm" value={format} onChange={(v) => setFormat(v as any)} options={[{ value: "csv", label: "CSV" }, { value: "json", label: "JSON" }]} /></div>
            <label className="cursor-pointer text-sm text-accent">
              Upload file…
              <input type="file" accept=".csv,.json,text/csv,application/json" className="hidden" onChange={async (e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                setFormat(file.name.endsWith(".json") ? "json" : "csv");
                setContent(await file.text());
              }} />
            </label>
          </div>
          <CodeArea value={content} onChange={setContent} rows={8} placeholder={format === "csv" ? "title,status\nHello,draft" : '[{ "title": "Hello" }]'} />
          {sourceCols.length > 0 && (
            <div>
              <div className="mb-2 text-sm font-medium text-foreground">Field mapping</div>
              <div className="grid gap-2 sm:grid-cols-2">
                {sourceCols.map((c) => (
                  <div key={c} className="flex items-center gap-2">
                    <code className="w-32 truncate text-xs text-foreground-muted">{c}</code>
                    <span className="text-foreground-muted">→</span>
                    <div className="flex-1">
                      <Select size="sm" value={mapping[c] ?? ""} onChange={(v) => setMapping((m) => ({ ...m, [c]: v }))} options={[{ value: "", label: "ignore" }, ...targets.map((t) => ({ value: t, label: t }))]} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
          <Code className="max-h-24 text-xs">Transactional import: validation, hooks, revisions and webhooks run as for single creates. Any error rolls back everything.</Code>
        </div>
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
