import { useRef, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Input, Select } from "@dem-ui/core/base";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { FileText, ImageIcon, Trash2, Upload } from "lucide-react";
import { api } from "../lib/api";
import { Code, Empty, fmtDate, useAction, useAsync } from "../lib/ui";

const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

export function MediaPage() {
  const { data, reload } = useAsync(() => api.get<any[]>("/system/media"), []);
  const [drag, setDrag] = useState(false);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<any>(null);
  const input = useRef<HTMLInputElement>(null);
  const act = useAction();

  const upload = async (files: FileList | File[]) => {
    if (!files.length) return;
    const fd = new FormData();
    for (const f of Array.from(files)) fd.append("file", f);
    setBusy(true);
    await act(() => api.post("/system/media", fd), `${files.length} file(s) uploaded`);
    setBusy(false);
    reload();
  };

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Media library" subtitle="Driver: local filesystem (S3 / R2 in settings) · on-the-fly transforms ?w=&h=&fit=&format=webp|avif">
        <Button size="sm" icon={<Upload className="h-4 w-4" />} isLoading={busy} onClick={() => input.current?.click()}>
          Upload
        </Button>
        <input ref={input} type="file" multiple className="hidden" onChange={(e) => e.target.files && upload(e.target.files)} />
      </TabHeading>

      <div
        onDragOver={(e) => (e.preventDefault(), setDrag(true))}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          upload(e.dataTransfer.files);
        }}
        className={`rounded-card border border-dashed px-6 py-8 text-center text-sm transition-colors ${drag ? "border-accent bg-accent/10 text-foreground" : "border-border text-foreground-muted"}`}
      >
        Drop images and files here
      </div>

      {data && data.length === 0 ? (
        <Empty icon={ImageIcon} title="No files" />
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
          {(data ?? []).map((m) => (
            <button key={m.id} onClick={() => setOpen(m)} className="group overflow-hidden rounded-card border border-border bg-white/[0.03] text-left hover:border-border-strong">
              <div className="flex aspect-square items-center justify-center overflow-hidden bg-black/30">
                {m.mime.startsWith("image/") ? (
                  <img src={`${m.url}?w=320&h=320&fit=cover&format=webp`} alt={m.alt ?? ""} className="h-full w-full object-cover transition-transform group-hover:scale-[1.03]" loading="lazy" />
                ) : (
                  <FileText className="h-10 w-10 text-foreground-muted" strokeWidth={1.25} />
                )}
              </div>
              <div className="px-3 py-2">
                <div className="truncate text-sm text-foreground">{m.original_name}</div>
                <div className="text-xs text-foreground-muted">
                  {kb(m.size)}
                  {m.width ? ` · ${m.width}×${m.height}` : ""}
                </div>
              </div>
            </button>
          ))}
        </div>
      )}
      {open && <MediaDetail media={open} onClose={() => setOpen(null)} onChanged={() => (setOpen(null), reload())} />}
    </div>
  );
}

function MediaDetail({ media, onClose, onChanged }: { media: any; onClose: () => void; onChanged: () => void }) {
  const [alt, setAlt] = useState(media.alt ?? "");
  const [w, setW] = useState("640");
  const [format, setFormat] = useState("webp");
  const act = useAction();
  const isImage = media.mime.startsWith("image/");
  const variant = `${media.url}?w=${w}&format=${format}`;
  return (
    <Modal isOpen onClose={onClose} size="4xl">
      <ModalHeader>{media.original_name}</ModalHeader>
      <ModalBody>
        <div className="grid gap-6 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
          <div className="flex items-center justify-center overflow-hidden rounded-card border border-border bg-black/40">
            {isImage ? <img src={variant} alt={alt} className="max-h-[420px] w-full object-contain" /> : <FileText className="m-16 h-16 w-16 text-foreground-muted" />}
          </div>
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap gap-1.5">
              <Badge size="sm">{media.mime}</Badge>
              <Badge size="sm">{kb(media.size)}</Badge>
              <Badge size="sm">{media.driver}</Badge>
              <Badge size="sm">#{media.id}</Badge>
            </div>
            <div className="text-xs text-foreground-muted">Uploaded {fmtDate(media.created_at)}</div>
            <Input label="Alt text" value={alt} onChange={setAlt} />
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
        <Button variant="danger" icon={<Trash2 className="h-4 w-4" />} onClick={async () => (await act(() => api.del(`/system/media/${media.id}`), "File deleted")) && onChanged()}>
          Delete
        </Button>
        <Button onClick={async () => (await act(() => api.patch(`/system/media/${media.id}`, { alt }), "Saved")) && onChanged()}>Save</Button>
      </ModalFooter>
    </Modal>
  );
}
