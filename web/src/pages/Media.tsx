import { useRef, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Card, Checkbox, Code, Divider, Figure, Image, Input, Nav, Paragraph, Select, Text, Textarea } from "@dem-ui/core/base";
import { DeleteButton, ListToolbar, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { Crosshair, FileText, Folder, FolderPlus, Files, ImageIcon, Pencil, RefreshCw, Search, Trash2, Upload } from "lucide-react";
import { useAccess } from "../lib/access";
import { api, apiUrl } from "../lib/api";
import { Empty, FileButton, fmtDate, useAction, useAsync, useToast } from "../lib/ui";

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
  const [unused, setUnused] = useState(false);
  const folders = useAsync(() => api.get<FolderRow[]>("/system/media/folders"), []);
  const { data, reload } = useAsync(() => api.get<any[]>(`/system/media?${new URLSearchParams({ ...(folder ? { folder } : {}), ...(q.trim() ? { q: q.trim() } : {}), ...(unused ? { unused: "1" } : {}) })}`), [folder, q, unused]);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<any>(null);
  const edit = useAccess().canEdit("media");
  const [editingFolder, setEditingFolder] = useState<Partial<FolderRow> | null>(null);
  const act = useAction();
  const toast = useToast();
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

  const navItem = (value: string, label: string, NavIcon: any, count?: number, depth = 0, f?: FolderRow) => (
    <Box key={value || "all"} className="group flex items-center rounded-control text-foreground-muted hover:bg-white/5 has-aria-[current]:bg-accent/15 has-aria-[current]:text-foreground">
      <Button
        variant="nav"
        size="row"
        aria-current={folder === value || undefined}
        className="min-w-0 flex-1 bg-transparent px-2.5 hover:bg-transparent aria-[current]:bg-transparent"
        style={{ paddingLeft: 10 + depth * 14 }}
        onClick={() => setFolder(value)}
        icon={<NavIcon className="h-4 w-4" />}
      >
        <Text isTruncated>{label}</Text>
        {count !== undefined && (
          <Text size="xs" className="ml-auto tabular-nums opacity-70">
            {count}
          </Text>
        )}
      </Button>
      {f && edit && (
        <Box className="flex pr-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <Button variant="text" size="text" className="p-1" aria-label={`Rename ${f.name}`} icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => setEditingFolder(f)} />
          <DeleteButton
            title={`Delete folder "${f.name}"?`}
            question="Its files and subfolders move up one level. No file is deleted."
            confirmLabel="Delete folder"
            buttonProps={{ variant: "text", size: "text", className: "p-1 hover:text-danger", "aria-label": `Delete ${f.name}`, icon: <Trash2 className="h-3.5 w-3.5" /> }}
            onDelete={() => api.del(`/system/media/folders/${f.id}`)}
            onDeleted={() => {
              toast("ok", "Folder deleted");
              if (folder === String(f.id)) setFolder("");
              refresh();
            }}
          />
        </Box>
      )}
    </Box>
  );

  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Media library" subtitle="Folders, focal-point crops, alt text and captions · on-the-fly transforms ?w=&h=&fit=&format=webp|avif">
        {edit && <Button size="sm" variant="secondary" icon={<FolderPlus className="h-4 w-4" />} onClick={() => setEditingFolder({ parent_id: current ? current.id : null })}>
          Folder
        </Button>}
        {edit && <FileButton multiple size="sm" icon={<Upload className="h-4 w-4" />} isLoading={busy} onPick={upload}>
          Upload
        </FileButton>}
      </TabHeading>

      <Box className="grid gap-6 lg:grid-cols-[220px_minmax(0,1fr)]">
        <Nav className="flex flex-col gap-0.5" aria-label="Folders">
          {navItem("", "All files", Files)}
          {navItem("root", "Not in a folder", Folder)}
          {ordered.length > 0 && <Divider spacing="none" className="my-1.5" />}
          {ordered.map((f) => navItem(String(f.id), f.name, Folder, f.files, f.depth, f))}
        </Nav>

        <Box className="flex min-w-0 flex-col gap-4">
          <ListToolbar search={q} onSearchChange={setQ} searchPlaceholder="Search name, alt, title…">
            <Text size="sm" isMuted>
              {current ? current.name : folder === "root" ? "Not in a folder" : "All files"} · {data?.length ?? 0} file(s)
            </Text>
            <Checkbox label="Not used by any record" checked={unused} onChange={setUnused} />
          </ListToolbar>

          {edit && <Box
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
          </Box>}

          {data && data.length === 0 ? (
            <Empty icon={ImageIcon} title={q ? "No matches" : "No files here"} />
          ) : (
            <Box className="grid grid-cols-2 gap-4 sm:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
              {(data ?? []).map((m) => (
                <Button key={m.id} variant="tile" className="overflow-hidden p-0" onClick={() => setOpen(m)}>
                  <Box className="flex aspect-square items-center justify-center overflow-hidden bg-black/30">
                    {m.mime.startsWith("image/") ? (
                      <Image src={`${apiUrl(m.url)}?w=320&h=320&fit=cover&format=webp&${ver(m)}`} alt={m.alt ?? ""} className="h-full w-full transition-transform group-hover:scale-[1.03]" />
                    ) : (
                      <FileText className="h-10 w-10 text-foreground-muted" strokeWidth={1.25} />
                    )}
                  </Box>
                  <Box className="px-3 py-2">
                    <Paragraph isTruncated size="sm" className="text-foreground">{m.title || m.original_name}</Paragraph>
                    <Box className="flex items-center gap-1.5 text-xs text-foreground-muted">
                      {kb(m.size)}
                      {m.width ? ` · ${m.width}×${m.height}` : ""}
                      {m.focal_x !== null && m.focal_x !== undefined && <Crosshair className="h-3 w-3" aria-label="Focal point set" />}
                    </Box>
                  </Box>
                </Button>
              ))}
            </Box>
          )}
        </Box>
      </Box>

      {open && <MediaDetail media={open} folders={ordered} onClose={() => setOpen(null)} onChanged={(next) => (next ? setOpen(next) : setOpen(null), refresh())} />}
      {editingFolder && <FolderModal folder={editingFolder} folders={ordered} onClose={() => setEditingFolder(null)} onSaved={() => (setEditingFolder(null), folders.reload())} />}
    </Box>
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
        <Box className="flex flex-col gap-4">
          <Input label="Name" value={name} onChange={setName} autoFocus />
          <Select label="Inside" placeholder="— top level —" value={parent} onChange={setParent} options={folderOptions(folders, folder.id)} />
        </Box>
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
  const edit = useAccess().canEdit("media");
  const [busy, setBusy] = useState<string | null>(null);
  const act = useAction();
  const toast = useToast();
  const uses = useAsync(() => api.get<{ model: string | null; id: string | number | null; field: string | null }[]>(`/system/media/${media.id}/usage`), [media.id]).data;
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
    <Modal isOpen onClose={onClose} size="wide">
      <ModalHeader>{media.title || media.original_name}</ModalHeader>
      <ModalBody>
        <Box className="grid gap-6 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
          <Box className="flex flex-col gap-3">
            {isImage ? (
              <>
                <Card variant="outline" className="items-center justify-center overflow-hidden bg-black/40">
                  {/* Click the image to set the focal point: crops keep it in frame. */}
                  <Box
                    className="relative cursor-crosshair"
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setFocal({ x: +((e.clientX - r.left) / r.width).toFixed(3), y: +((e.clientY - r.top) / r.height).toFixed(3) });
                    }}
                  >
                    <Image priority src={`${apiUrl(media.url)}?w=960&format=webp&${ver(media)}`} alt={alt} className="pointer-events-none max-h-[400px] w-auto select-none" />
                    {focal && (
                      <Text className="pointer-events-none absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_2px_rgba(0,0,0,0.5)]" style={{ left: `${focal.x * 100}%`, top: `${focal.y * 100}%` }}>
                        <Text className="absolute top-1/2 left-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white" />
                      </Text>
                    )}
                  </Box>
                </Card>
                <Box className="flex flex-wrap items-center gap-3 text-xs text-foreground-muted">
                  <Crosshair className="h-3.5 w-3.5" />
                  {focal ? `Focal point ${Math.round(focal.x * 100)}% · ${Math.round(focal.y * 100)}%` : "Click the image to set the focal point (default: centre)"}
                  {focal && (
                    <Button size="xs" variant="ghost" onClick={() => setFocal(null)}>
                      Reset
                    </Button>
                  )}
                </Box>
                {!focalChanged && (
                  <Box className="flex flex-wrap items-end gap-3">
                    {[
                      ["square", 1, 1],
                      ["video", 16, 9],
                      ["portrait", 3, 4],
                    ].map(([aspect, a, b]) => (
                      <Figure key={aspect} caption={`${a}:${b}`} className="gap-1 text-center [&_figcaption]:text-xs">
                        <Image priority aspect={aspect as "square"} roundness="control" src={`${apiUrl(media.url)}?w=${(a as number) * 30}&h=${(b as number) * 30}&fit=cover&format=webp&${ver(media)}`} alt="" className="h-20 w-auto border border-border" />
                      </Figure>
                    ))}
                  </Box>
                )}
                {focalChanged && <Paragraph size="xs" isMuted>Save to see the crops with the new focal point.</Paragraph>}
              </>
            ) : (
              <Card variant="outline" className="items-center justify-center bg-black/40">
                {media.mime.startsWith("image/") ? <Image src={apiUrl(media.url)} alt={alt} className="max-h-[420px]" /> : <FileText className="m-16 h-16 w-16 text-foreground-muted" />}
              </Card>
            )}
          </Box>
          <Box className="flex flex-col gap-4">
            <Box className="flex flex-wrap gap-1.5">
              <Badge>{media.mime}</Badge>
              <Badge>{kb(media.size)}</Badge>
              {media.width && <Badge>{media.width}×{media.height}</Badge>}
              <Badge>{media.driver}</Badge>
              <Badge>#{media.id}</Badge>
            </Box>
            <Paragraph size="xs" isMuted>
              {media.original_name} · uploaded {fmtDate(media.created_at)}
              {media.updated_at && media.updated_at !== media.created_at ? ` · changed ${fmtDate(media.updated_at)}` : ""}
            </Paragraph>
            {uses && (
              <Paragraph size="xs" isMuted>
                {uses.length ? `Used in: ${uses.slice(0, 8).map((u) => (u.model ? `${u.model} #${u.id} (${u.field})` : "a record you cannot open")).join(", ")}${uses.length > 8 ? ` and ${uses.length - 8} more` : ""}` : "Not used by any record"}
              </Paragraph>
            )}
            <Input label="Title" value={title} onChange={setTitle} />
            <Input label="Alt text" value={alt} onChange={setAlt} description="Describes the image for screen readers and search engines" />
            <Textarea rows={2} label="Caption" value={caption} onChange={setCaption} />
            <Select label="Folder" placeholder="— not in a folder —" value={folderId} onChange={setFolderId} options={folderOptions(folders).map((o) => (o.value === "" ? { ...o, label: "— not in a folder —" } : o))} />
            {isImage && (
              <>
                <Box className="grid grid-cols-2 gap-3">
                  <Input label="Width" type="number" value={w} onChange={setW} />
                  <Select label="Format" value={format} onChange={setFormat} options={["webp", "avif", "jpeg", "png"].map((f) => ({ value: f, label: f }))} />
                </Box>
                <Code isBlock>{variant}</Code>
              </>
            )}
          </Box>
        </Box>
      </ModalBody>
      <ModalFooter>
        <Box className={edit ? "mr-auto flex gap-2" : "hidden"}>
          <DeleteButton title="Delete this file?" question={uses?.length ? `Used in ${uses.length} place(s), which will point to a missing file. This cannot be undone.` : "No record uses it. This cannot be undone."} buttonProps={{ variant: "danger" }} onDelete={() => api.del(`/system/media/${media.id}`)} onDeleted={() => (toast("ok", "File deleted"), onChanged())}>
            Delete
          </DeleteButton>
          <FileButton variant="secondary" icon={<RefreshCw className="h-4 w-4" />} isLoading={busy === "replace"} onPick={([file]) => replace(file)}>
            Replace file
          </FileButton>
        </Box>
        <Button variant="secondary" onClick={onClose}>
          Close
        </Button>
        {edit && (
          <Button isLoading={busy === "save"} onClick={save}>
            Save
          </Button>
        )}
      </ModalFooter>
    </Modal>
  );
}
