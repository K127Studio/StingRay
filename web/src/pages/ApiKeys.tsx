import { useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Checkbox, Input } from "@dem-ui/core/base";
import { DataTable, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { useSchema } from "../App";
import { api } from "../lib/api";
import { Code, Empty, fmtDate, useAction, useAsync, useToast } from "../lib/ui";

const OPS = ["read", "create", "update", "delete"] as const;

export function ApiKeysPage() {
  const { data, reload } = useAsync(() => api.get<any[]>("/system/api-keys"), []);
  const { models } = useSchema();
  const [open, setOpen] = useState(false);
  const [secret, setSecret] = useState<string | null>(null);
  const [form, setForm] = useState({ name: "", ips: "", expiresAt: "", max: "", windowMs: "60000" });
  const [scopes, setScopes] = useState<Record<string, string[]>>({});
  const act = useAction();
  const toast = useToast();

  const toggle = (model: string, op: string, on: boolean) =>
    setScopes((s) => {
      const cur = new Set(s[model] ?? []);
      on ? cur.add(op) : cur.delete(op);
      return { ...s, [model]: [...cur] };
    });

  const create = async () => {
    const body = {
      name: form.name,
      scopes: Object.fromEntries(Object.entries(scopes).filter(([, v]) => v.length)),
      ipWhitelist: form.ips.split(",").map((s) => s.trim()).filter(Boolean),
      expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
      rateLimit: form.max ? { max: Number(form.max), windowMs: Number(form.windowMs) || 60000 } : null,
    };
    const r = await act(() => api.post("/system/api-keys", body));
    if (r) {
      setSecret(r.key);
      setOpen(false);
      setScopes({});
      setForm({ name: "", ips: "", expiresAt: "", max: "", windowMs: "60000" });
      reload();
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="API Keys" subtitle="Static server-to-server tokens · per-model and per-operation scopes, IP whitelist, expiry, rate limit" buttonLabel="New key" onButtonClick={() => setOpen(true)} />
      {secret && (
        <div className="rounded-card border border-accent/40 bg-accent/10 p-4">
          <div className="mb-2 text-sm font-medium text-foreground">Copy the key now: it won't be shown again.</div>
          <div className="flex items-center gap-2">
            <Code className="flex-1">{secret}</Code>
            <Button size="sm" variant="secondary" icon={<Copy className="h-4 w-4" />} onClick={() => (navigator.clipboard.writeText(secret), toast("ok", "Copied"))}>
              Copy
            </Button>
          </div>
          <div className="mt-2 text-xs text-foreground-muted">
            Usage: header <code>X-API-Key: {secret.slice(0, 10)}…</code> or <code>Authorization: Bearer sr_…</code>
          </div>
        </div>
      )}
      {data && data.length === 0 ? (
        <Empty icon={KeyRound} title="No API keys" />
      ) : (
        <DataTable
          data={data ?? []}
          keyExtractor={(k: any) => String(k.id)}
          density="compact"
          columns={[
            { key: "name", header: "Name" },
            { key: "prefix", header: "Prefix", render: (k: any) => <code className="text-xs">{k.prefix}…</code> },
            { key: "scopes", header: "Scopes", render: (k: any) => <div className="flex flex-wrap gap-1">{Object.entries(k.scopes ?? {}).map(([m, ops]: any) => <Badge key={m} size="sm">{m}: {ops.join(",")}</Badge>)}</div> },
            { key: "ip_whitelist", header: "IP", render: (k: any) => (k.ip_whitelist?.length ? k.ip_whitelist.join(", ") : "any") },
            { key: "expires_at", header: "Expires", render: (k: any) => fmtDate(k.expires_at) },
            { key: "last_used_at", header: "Last used", render: (k: any) => fmtDate(k.last_used_at) },
            { key: "revoked", header: "Status", render: (k: any) => <Badge size="sm" variant={k.revoked ? "danger" : "success"}>{k.revoked ? "revoked" : "active"}</Badge> },
          ]}
          rowActions={(k: any) => (
            <div className="flex gap-1">
              <Button size="xs" variant="ghost" onClick={async () => (await act(() => api.patch(`/system/api-keys/${k.id}`, { revoked: !k.revoked }))) && reload()}>
                {k.revoked ? "Reactivate" : "Revoke"}
              </Button>
              <Button size="xs" variant="ghost" aria-label="Delete" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={async () => (await act(() => api.del(`/system/api-keys/${k.id}`), "Key deleted")) && reload()} />
            </div>
          )}
        />
      )}

      <Modal isOpen={open} onClose={() => setOpen(false)} size="2xl">
        <ModalHeader>New API key</ModalHeader>
        <ModalBody>
          <div className="flex flex-col gap-4">
            <div className="grid gap-4 md:grid-cols-2">
              <Input label="Name" value={form.name} onChange={(v) => setForm({ ...form, name: v })} placeholder="orders-backend" />
              <Input label="Expires at" type="datetime-local" value={form.expiresAt} onChange={(v) => setForm({ ...form, expiresAt: v })} />
              <Input label="IP whitelist" description="Comma-separated IPs or CIDRs; empty = any" value={form.ips} onChange={(v) => setForm({ ...form, ips: v })} placeholder="10.0.0.0/8, 203.0.113.4" />
              <div className="grid grid-cols-2 gap-2">
                <Input label="Rate limit" type="number" value={form.max} placeholder="default" onChange={(v) => setForm({ ...form, max: v })} />
                <Input label="Window (ms)" type="number" value={form.windowMs} onChange={(v) => setForm({ ...form, windowMs: v })} />
              </div>
            </div>
            <div>
              <div className="mb-2 text-sm font-medium text-foreground">Scopes</div>
              <div className="flex flex-col divide-y divide-border rounded-control border border-border">
                {["*", ...models.map((m) => m.name)].map((m) => (
                  <div key={m} className="flex items-center gap-4 px-3 py-2">
                    <span className="w-40 text-sm text-foreground">{m === "*" ? "* all models" : m}</span>
                    {OPS.map((op) => (
                      <Checkbox key={op} label={op} checked={scopes[m]?.includes(op) ?? false} onChange={(v) => toggle(m, op, v)} />
                    ))}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button onClick={create} disabled={!form.name}>
            Generate key
          </Button>
        </ModalFooter>
      </Modal>
    </div>
  );
}
