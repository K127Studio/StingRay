import { useEffect, useState } from "react";
import { Badge, Button, Input, Select, Switch } from "@dem-ui/core/base";
import { ConfirmModal, DataTable } from "@dem-ui/core/functional";
import { DatabaseBackup, Download, RotateCcw, Save, Trash2 } from "lucide-react";
import { api, download } from "../lib/api";
import { fmtDate, Panel, useAction, useAsync } from "../lib/ui";

interface Settings {
  enabled: boolean;
  intervalHours: number;
  keep: number;
  destination: "local" | "storage";
  content: Content;
}
type Content = "db" | "media" | "both";
interface Backup {
  name: string;
  kind: "manual" | "auto" | "safety";
  content: Content;
  destination: string;
  driver: string;
  size: number;
  created_at: string;
}

const size = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
const CONTENT_OPTIONS = [
  { value: "db", label: "Database" },
  { value: "media", label: "Media files" },
  { value: "both", label: "Database + media" },
];
const CONTENT_LABEL: Record<Content, string> = { db: "database", media: "media", both: "database + media" };
const RESTORE_TEXT: Record<Content, string> = {
  db: "All content, schema, users and settings go back to that moment. Changes made since then are replaced.",
  media: "Every file in the backup is written back over the current one with the same storage key. Files added later stay as they are; the database is not touched.",
  both: "The database goes back to that moment and every file in the backup is written back. Changes made since then are replaced.",
};

const KIND: Record<Backup["kind"], { label: string; variant: any }> = {
  manual: { label: "manual", variant: "primary" },
  auto: { label: "automatic", variant: "neutral" },
  safety: { label: "before restore", variant: "warning" },
};

export function BackupSettings() {
  const { data, reload } = useAsync(() => api.get<{ settings: Settings; backups: Backup[] }>("/system/backups"), []);
  const [s, setS] = useState<Settings | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const [deleting, setDeleting] = useState<Backup | null>(null);
  const [now, setNow] = useState<Content>("db");
  const act = useAction();
  useEffect(() => {
    if (data && !s) {
      setS(data.settings);
      setNow(data.settings.content ?? "db");
    }
  }, [data]);

  const saveSettings = async () => {
    setBusy("settings");
    const r = await act(() => api.put("/system/backups/settings", s), "Backup schedule saved");
    setBusy(null);
    if (r) setS(r);
  };

  return (
    <div className="flex flex-col gap-5">
      <Panel
        title="Automatic backups"
        subtitle="The database, the media files or both, taken while the API keeps running"
        actions={
          <Button size="sm" icon={<Save className="h-4 w-4" />} isLoading={busy === "settings"} onClick={saveSettings} disabled={!s}>
            Save
          </Button>
        }
      >
        {s && (
          <div className="flex flex-col gap-5">
            <Switch checked={s.enabled} onChange={(v) => setS({ ...s, enabled: v })} label="Back up automatically" description="Checked every 5 minutes against the interval" />
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
              <Input label="Every (hours)" type="number" min={1} value={String(s.intervalHours)} onChange={(v) => setS({ ...s, intervalHours: Number(v) })} disabled={!s.enabled} />
              <Input label="Keep (automatic backups)" type="number" min={1} value={String(s.keep)} onChange={(v) => setS({ ...s, keep: Number(v) })} disabled={!s.enabled} description="Older ones are deleted" />
              <Select label="Back up" value={s.content ?? "db"} onChange={(v) => setS({ ...s, content: v as Content })} options={CONTENT_OPTIONS} />
              <Select
                label="Store in"
                value={s.destination}
                onChange={(v) => setS({ ...s, destination: v as Settings["destination"] })}
                options={[
                  { value: "local", label: "Server disk (data/backups)" },
                  { value: "storage", label: "Media storage (S3 / R2 / local)" },
                ]}
              />
            </div>
          </div>
        )}
      </Panel>

      <Panel
        title="Backups"
        subtitle="Restoring puts back what the backup holds: the database, the media files or both. A safety backup of the same content is taken first."
        actions={
          <div className="flex items-center gap-2">
            <div className="w-44">
              <Select size="sm" aria-label="What to back up" value={now} onChange={(v) => setNow(v as Content)} options={CONTENT_OPTIONS} />
            </div>
            <Button size="sm" icon={<DatabaseBackup className="h-4 w-4" />} isLoading={busy === "create"} onClick={async () => (setBusy("create"), await act(() => api.post("/system/backups", { content: now }), "Backup created"), setBusy(null), reload())}>
              Back up now
            </Button>
          </div>
        }
      >
        <DataTable
          data={data?.backups ?? []}
          keyExtractor={(b: Backup) => b.name}
          density="compact"
          isLoading={!data}
          emptyState={<div className="py-8 text-center text-sm text-foreground-muted">No backups yet.</div>}
          columns={[
            { key: "created_at", header: "Taken", render: (b: Backup) => fmtDate(b.created_at) },
            {
              key: "kind",
              header: "Kind",
              render: (b: Backup) => (
                <Badge size="sm" variant={KIND[b.kind].variant}>
                  {KIND[b.kind].label}
                </Badge>
              ),
            },
            { key: "content", header: "Contains", render: (b: Backup) => <span className="text-foreground">{CONTENT_LABEL[b.content ?? "db"]}</span> },
            { key: "size", header: "Size", render: (b: Backup) => <span className="tabular-nums">{size(b.size)}</span> },
            { key: "destination", header: "Where", render: (b: Backup) => <span className="text-foreground-muted">{b.destination === "local" ? "server disk" : `storage · ${b.driver}`}</span> },
            { key: "name", header: "File", render: (b: Backup) => <code className="text-xs text-foreground-muted">{b.name}</code> },
          ]}
          rowActions={(b: Backup) => (
            <div className="flex gap-1">
              <Button size="xs" variant="ghost" icon={<Download className="h-3.5 w-3.5" />} aria-label={`Download ${b.name}`} onClick={() => act(() => download(`/system/backups/${b.name}/download`, b.name))} />
              <Button size="xs" variant="ghost" icon={<RotateCcw className="h-3.5 w-3.5" />} onClick={() => setRestoring(b)}>
                Restore
              </Button>
              <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} aria-label={`Delete ${b.name}`} onClick={() => setDeleting(b)} />
            </div>
          )}
        />
      </Panel>

      <ConfirmModal
        isOpen={!!restoring}
        onClose={() => setRestoring(null)}
        tone="danger"
        title="Restore this backup?"
        question={restoring ? `Backup of ${fmtDate(restoring.created_at)} (${CONTENT_LABEL[restoring.content ?? "db"]}). ${RESTORE_TEXT[restoring.content ?? "db"]}` : ""}
        detail={`A safety backup of the current ${restoring ? CONTENT_LABEL[restoring.content ?? "db"] : ""} is taken first, so you can undo this by restoring it.${restoring?.content !== "media" ? " You may need to sign in again." : ""}`}
        confirmLabel="Restore"
        onConfirm={async () => {
          const r = await act(() => api.post(`/system/backups/${restoring!.name}/restore`), "Backup restored");
          const reloadPage = restoring!.content !== "media";
          setRestoring(null);
          if (r && reloadPage) window.location.reload();
          else if (r) reload();
        }}
      />
      <ConfirmModal
        isOpen={!!deleting}
        onClose={() => setDeleting(null)}
        tone="danger"
        title="Delete this backup?"
        question={deleting ? `${deleting.name} is removed for good.` : ""}
        confirmLabel="Delete"
        onConfirm={async () => {
          await act(() => api.del(`/system/backups/${deleting!.name}`), "Backup deleted");
          setDeleting(null);
          reload();
        }}
      />
    </div>
  );
}
