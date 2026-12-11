import { useRef, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Input, Select } from "@dem-ui/core/base";
import { ConfirmModal, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { Crosshair, FileText, Folder, FolderPlus, Files, ImageIcon, Pencil, RefreshCw, Search, Trash2, Upload } from "lucide-react";
import { api } from "../lib/api";
import { Code, Empty, fmtDate, useAction, useAsync } from "../lib/ui";

const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
/** Cache-busting suffix: a replaced file or a new focal point changes the image behind the same URL. */
const ver = (m: any) => `v=${encodeURIComponent(m.updated_at ?? m.created_at)}`;

interface FolderRow {
  id: number;
  name: string;
  parent_id: number | null;
  files: number;
}

/** Folders in tree order, each with its depth. */
function tree(folders: FolderRow[]) {
  const out: (FolderRow & { depth: number })[] = [];
  const walk = (parent: number | null, depth: number) => {
    for (const f of folders.filter((x) => x.parent_id === parent)) {
      out.push({ ...f, depth });
      walk(f.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function MediaPage() {
  // "" = every file, "root" = files outside folders, otherwise a folder id.
  const [folder, setFolder] = useState("");
  const [q, setQ] = useState("");
  const folders = useAsync(() => api.get<FolderRow[]>("/system/media/folders"), []);
  const { data, reload } = useAsync(() => api.get<any[]>(`/system/media?${new URLSearchParams({ ...(folder ? { folder } : {}), ...(q.trim() ? { q: q.trim() } : {}) })}`), [folder, q]);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<any>(null);
  const [editingFolder, setEditingFolder] = useState<Partial<FolderRow> | null>(null);
  const [deletingFolder, setDeletingFolder] = useState<FolderRow | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const act = useAction();
  const ordered = tree(folders.data ?? []);
  const current = ordered.find((f) => String(f.id) === folder);

  const refresh = () => {
    reload();
    folders.reload();
  };

  const upload = async (files: FileList | File[]) => {
    if (!files.length) return;
    const fd = new FormData();
    for (const f of Array.from(files)) fd.append("file", f);
    if (folder && folder !== "root") fd.append("folder", folder);
    setBusy(true);
    await act(() => api.post("/system/media", fd), `${files.length} file(s) uploaded`);
    setBusy(false);
    refresh();
  };

  const navItem = (value: string, label: string, Icon: any, count?: number, depth = 0, f?: FolderRow) => (
    <div key={value || "all"} className={`group flex items-center rounded-control ${folder === value ? "bg-accent/15 text-foreground" : "text-foreground-muted hover:bg-white/5 hover:text-foreground"}`}>
      <button className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left text-sm" style={{ paddingLeft: 10 + depth * 14 }} onClick={() => setFolder(value)}>
        <Icon className="h-4 w-4 shrink-0" />
        <span className="truncate">{label}</span>
        {count !== undefined && <span className="ml-auto text-xs tabular-nums opacity-70">{count}</span>}
      </button>
      {f && (
        <span className="flex pr-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <button className="p-1 hover:text-foreground" aria-label={`Rename ${f.name}`} onClick={() => setEditingFolder(f)}>
            <Pencil className="h-3.5 w-3.5" />
          </button>
          <button className="p-1 hover:text-danger" aria-label={`Delete ${f.name}`} onClick={() => setDeletingFolder(f)}>
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </span>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Media library" subtitle="Folders, focal-point crops, alt text and captions · on-the-fly transforms ?w=&h=&fit=&format=webp|avif">
        <Button size="sm" variant="secondary" icon={<FolderPlus className="h-4 w-4" />} onClick={() => setEditingFolder({ parent_id: current ? current.id : null })}>
          Folder
        </Button>
        <Button size="sm" icon={<Upload className="h-4 w-4" />} isLoading={busy} onClick={() => input.current?.click()}>
          Upload
        </Button>
        <input ref={input} type="file" multiple className="hidden" onChange={(e) => (e.target.files && upload(e.target.files), (e.target.value = ""))} />
      </TabHeading>

      <div className="grid gap-6 lg:grid-cols-[220px_minmax(0,1fr)]">
        <nav className="flex flex-col gap-0.5" aria-label="Folders">
          {navItem("", "All files", Files)}
          {navItem("root", "Not in a folder", Folder)}
          {ordered.length > 0 && <div className="my-1.5 h-px bg-border" />}
          {ordered.map((f) => navItem(String(f.id), f.name, Folder, f.files, f.depth, f))}
        </nav>

        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <div className="w-full sm:w-72">
              <Input size="sm" leftIcon={<Search className="h-4 w-4" />} placeholder="Search name, alt, title…" value={q} onChange={setQ} />
            </div>
            <span className="text-sm text-foreground-muted">
              {current ? current.name : folder === "root" ? "Not in a folder" : "All files"} · {data?.length ?? 0} file(s)
            </span>
          </div>

          <div
            onDragOver={(e) => (e.preventDefault(), setDrag(true))}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDrag(false);
              upload(e.dataTransfer.files);
            }}
            className={`rounded-card border border-dashed px-6 py-6 text-center text-sm transition-colors ${drag ? "border-accent bg-accent/10 text-foreground" : "border-border text-foreground-muted"}`}
          >
            Drop images and files here{current ? ` to add them to "${current.name}"` : ""}
          </div>

          {data && data.length === 0 ? (
            <Empty icon={ImageIcon} title={q ? "No matches" : "No files here"} />
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
              {(data ?? []).map((m) => (
                <button key={m.id} onClick={() => setOpen(m)} className="group overflow-hidden rounded-card border border-border bg-white/[0.03] text-left hover:border-border-strong">
                  <div className="flex aspect-square items-center justify-center overflow-hidden bg-black/30">
                    {m.mime.startsWith("image/") ? (
                      <img src={`${m.url}?w=320&h=320&fit=cover&format=webp&${ver(m)}`} alt={m.alt ?? ""} className="h-full w-full object-cover transition-transform group-hover:scale-[1.03]" loading="lazy" />
                    ) : (
                      <FileText className="h-10 w-10 text-foreground-muted" strokeWidth={1.25} />
                    )}
                  </div>
                  <div className="px-3 py-2">
                    <div className="truncate text-sm text-foreground">{m.title || m.original_name}</div>
                    <div className="flex items-center gap-1.5 text-xs text-foreground-muted">
                      {kb(m.size)}
                      {m.width ? ` · ${m.width}×${m.height}` : ""}
                      {m.focal_x !== null && m.focal_x !== undefined && <Crosshair className="h-3 w-3" aria-label="Focal point set" />}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {open && <MediaDetail media={open} folders={ordered} onClose={() => setOpen(null)} onChanged={(next) => (next ? setOpen(next) : setOpen(null), refresh())} />}
      {editingFolder && <FolderModal folder={editingFolder} folders={ordered} onClose={() => setEditingFolder(null)} onSaved={() => (setEditingFolder(null), folders.reload())} />}
      <ConfirmModal
        isOpen={!!deletingFolder}
        onClose={() => setDeletingFolder(null)}
        tone="danger"
        title={`Delete folder "${deletingFolder?.name}"?`}
        question="Its files and subfolders move up one level. No file is deleted."
        confirmLabel="Delete folder"
        onConfirm={async () => {
          const ok = await act(() => api.del(`/system/media/folders/${deletingFolder!.id}`), "Folder deleted");
          if (ok && folder === String(deletingFolder!.id)) setFolder("");
          setDeletingFolder(null);
          refresh();
        }}
      />
    </div>
  );
}

function folderOptions(folders: (FolderRow & { depth: number })[], exclude?: number) {
  // A folder cannot move inside itself or its own subfolders.
  const blocked = new Set<number>();
  if (exclude !== undefined) {
    blocked.add(exclude);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of folders) if (f.parent_id !== null && blocked.has(f.parent_id) && !blocked.has(f.id)) (blocked.add(f.id), (grew = true));
    }
  }
  return [{ value: "", label: "— top level —" }, ...folders.filter((f) => !blocked.has(f.id)).map((f) => ({ value: String(f.id), label: `${"  ".repeat(f.depth)}${f.depth ? "└ " : ""}${f.name}` }))];
}

function FolderModal({ folder, folders, onClose, onSaved }: { folder: Partial<FolderRow>; folders: (FolderRow & { depth: number })[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(folder.name ?? "");
  const [parent, setParent] = useState(folder.parent_id ? String(folder.parent_id) : "");
  const act = useAction();
  const save = async () => {
    const body = { name, parentId: parent || null };
    const ok = await act(() => (folder.id ? api.patch(`/system/media/folders/${folder.id}`, body) : api.post("/system/media/folders", body)), folder.id ? "Folder saved" : "Folder created");
    if (ok) onSaved();
  };
  return (
    <Modal isOpen onClose={onClose} size="md">
      <ModalHeader>{folder.id ? "Edit folder" : "New folder"}</ModalHeader>
      <ModalBody>
        <div className="flex flex-col gap-4">
          <Input label="Name" value={name} onChange={setName} autoFocus />
          <Select label="Inside" placeholder="— top level —" value={parent} onChange={setParent} options={folderOptions(folders, folder.id)} />
        </div>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button onClick={save} disabled={!name.trim()}>
          Save
        </Button>
      </ModalFooter>
    </Modal>
  );
}

function MediaDetail({ media, folders, onClose, onChanged }: { media: any; folders: (FolderRow & { depth: number })[]; onClose: () => void; onChanged: (next?: any) => void }) {
  const [alt, setAlt] = useState(media.alt ?? "");
  const [title, setTitle] = useState(media.title ?? "");
  const [caption, setCaption] = useState(media.caption ?? "");
  const [folderId, setFolderId] = useState(media.folder_id ? String(media.folder_id) : "");
  const [focal, setFocal] = useState<{ x: number; y: number } | null>(media.focal_x !== null && media.focal_x !== undefined ? { x: media.focal_x, y: media.focal_y } : null);
  const [w, setW] = useState("640");
  const [format, setFormat] = useState("webp");
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const replaceInput = useRef<HTMLInputElement>(null);
  const act = useAction();
  const isImage = media.mime.startsWith("image/") && media.mime !== "image/svg+xml";
  const variant = `${media.url}?w=${w}&format=${format}`;
  const focalChanged = JSON.stringify(focal) !== JSON.stringify(media.focal_x !== null && media.focal_x !== undefined ? { x: media.focal_x, y: media.focal_y } : null);

  const save = async () => {
    setBusy("save");
    const next = await act(() => api.patch(`/system/media/${media.id}`, { alt, title, caption, folderId: folderId || null, ...(focalChanged ? { focal } : {}) }), "Saved");
    setBusy(null);
    if (next) onChanged();
  };

  const replace = async (file?: File) => {
    if (!file) return;
    const fd = new FormData();
    fd.append("file", file);
    setBusy("replace");
    const next = await act(() => api.post(`/system/media/${media.id}/replace`, fd), "File replaced: every record using it now shows the new one");
    setBusy(null);
    if (next) onChanged({ ...next, url: `/media/${next.id}/${encodeURIComponent(next.original_name)}` });
  };

  return (
    <Modal isOpen onClose={onClose} size="5xl">
      <ModalHeader>{media.title || media.original_name}</ModalHeader>
      <ModalBody>
        <div className="grid gap-6 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
          <div className="flex flex-col gap-3">
            {isImage ? (
              <>
                <div className="flex items-center justify-center overflow-hidden rounded-card border border-border bg-black/40">
                  {/* Click the image to set the focal point: crops keep it in frame. */}
                  <div
                    className="relative cursor-crosshair"
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setFocal({ x: +((e.clientX - r.left) / r.width).toFixed(3), y: +((e.clientY - r.top) / r.height).toFixed(3) });
                    }}
                  >
                    <img src={`${media.url}?w=960&format=webp&${ver(media)}`} alt={alt} className="block max-h-[400px] w-auto max-w-full select-none" draggable={false} />
                    {focal && (
                      <span className="pointer-events-none absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_2px_rgba(0,0,0,0.5)]" style={{ left: `${focal.x * 100}%`, top: `${focal.y * 100}%` }}>
                        <span className="absolute top-1/2 left-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white" />
                      </span>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-xs text-foreground-muted">
                  <Crosshair className="h-3.5 w-3.5" />
                  {focal ? `Focal point ${Math.round(focal.x * 100)}% · ${Math.round(focal.y * 100)}%` : "Click the image to set the focal point (default: centre)"}
                  {focal && (
                    <Button size="xs" variant="ghost" onClick={() => setFocal(null)}>
                      Reset
                    </Button>
                  )}
                </div>
                {!focalChanged && (
                  <div className="flex flex-wrap items-end gap-3">
                    {[
                      [1, 1, "1:1"],
                      [16, 9, "16:9"],
                      [3, 4, "3:4"],
                    ].map(([a, b, label]) => (
                      <div key={label as string} className="flex flex-col gap-1">
                        <img src={`${media.url}?w=${(a as number) * 30}&h=${(b as number) * 30}&fit=cover&format=webp&${ver(media)}`} alt="" className="h-20 w-auto rounded-control border border-border object-cover" style={{ aspectRatio: `${a}/${b}` }} />
                        <span className="text-center text-xs text-foreground-muted">{label}</span>
                      </div>
                    ))}
                  </div>
                )}
                {focalChanged && <div className="text-xs text-foreground-muted">Save to see the crops with the new focal point.</div>}
              </>
            ) : (
              <div className="flex items-center justify-center rounded-card border border-border bg-black/40">
                {media.mime.startsWith("image/") ? <img src={media.url} alt={alt} className="max-h-[420px]" /> : <FileText className="m-16 h-16 w-16 text-foreground-muted" />}
              </div>
            )}
          </div>
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap gap-1.5">
              <Badge size="sm">{media.mime}</Badge>
              <Badge size="sm">{kb(media.size)}</Badge>
              {media.width && <Badge size="sm">{media.width}×{media.height}</Badge>}
              <Badge size="sm">{media.driver}</Badge>
              <Badge size="sm">#{media.id}</Badge>
            </div>
            <div className="text-xs text-foreground-muted">
              {media.original_name} · uploaded {fmtDate(media.created_at)}
              {media.updated_at && media.updated_at !== media.created_at ? ` · changed ${fmtDate(media.updated_at)}` : ""}
            </div>
            <Input label="Title" value={title} onChange={setTitle} />
            <Input label="Alt text" value={alt} onChange={setAlt} description="Describes the image for screen readers and search engines" />
            <Input as="textarea" rows={2} label="Caption" value={caption} onChange={setCaption} />
            <Select label="Folder" placeholder="— not in a folder —" value={folderId} onChange={setFolderId} options={folderOptions(folders).map((o) => (o.value === "" ? { ...o, label: "— not in a folder —" } : o))} />
            {isImage && (
              <>
                <div className="grid grid-cols-2 gap-3">
                  <Input label="Width" type="number" value={w} onChange={setW} />
                  <Select label="Format" value={format} onChange={setFormat} options={["webp", "avif", "jpeg", "png"].map((f) => ({ value: f, label: f }))} />
                </div>
                <Code className="text-xs">{variant}</Code>
              </>
            )}
          </div>
        </div>
      </ModalBody>
      <ModalFooter>
        <div className="mr-auto flex gap-2">
          <Button variant="danger" icon={<Trash2 className="h-4 w-4" />} onClick={() => setConfirmDelete(true)}>
            Delete
          </Button>
          <Button variant="secondary" icon={<RefreshCw className="h-4 w-4" />} isLoading={busy === "replace"} onClick={() => replaceInput.current?.click()}>
            Replace file
          </Button>
          <input ref={replaceInput} type="file" className="hidden" onChange={(e) => (replace(e.target.files?.[0]), (e.target.value = ""))} />
        </div>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
        <Button isLoading={busy === "save"} onClick={save}>
          Save
        </Button>
      </ModalFooter>
      <ConfirmModal
        isOpen={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        tone="danger"
        title="Delete this file?"
        question="Records that use it will point to a missing file. This cannot be undone."
        confirmLabel="Delete"
        onConfirm={async () => {
          const ok = await act(() => api.del(`/system/media/${media.id}`), "File deleted");
          setConfirmDelete(false);
          if (ok) onChanged();
        }}
      />
    </Modal>
  );
}
