import { useState } from "react";
import { FormNote, TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Card, Checkbox, Code, Fieldset, Input, Paragraph, Text } from "@dem-ui/core/base";
import { DataTable, DeleteButton, Modal, ModalBody, ModalFooter, ModalHeader } from "@dem-ui/core/functional";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { useSchema } from "../App";
import { api } from "../lib/api";
import { Copyable, Empty, fmtDate, useAction, useAsync, useToast } from "../lib/ui";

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
    <Box className="flex flex-col gap-6">
      <TabHeading title="API Keys" subtitle="Static server-to-server tokens · per-model and per-operation scopes, IP whitelist, expiry, rate limit" buttonLabel="New key" onButtonClick={() => setOpen(true)} />
      {secret && (
        <FormNote className="rounded-card p-4">
          <Paragraph size="sm" weight="medium" className="mb-2">Copy the key now: it won't be shown again.</Paragraph>
          <Copyable value={secret} />
          <Paragraph size="xs" isMuted className="mt-2">
            Usage: header <Code>X-API-Key: {secret.slice(0, 10)}…</Code> or <Code>Authorization: Bearer sr_…</Code>
          </Paragraph>
        </FormNote>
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
            { key: "prefix", header: "Prefix", render: (k: any) => <Code size="xs">{k.prefix}…</Code> },
            { key: "scopes", header: "Scopes", render: (k: any) => <Box className="flex flex-wrap gap-1">{Object.entries(k.scopes ?? {}).map(([m, ops]: any) => <Badge key={m}>{m}: {ops.join(",")}</Badge>)}</Box> },
            { key: "ip_whitelist", header: "IP", render: (k: any) => (k.ip_whitelist?.length ? k.ip_whitelist.join(", ") : "any") },
            { key: "expires_at", header: "Expires", render: (k: any) => fmtDate(k.expires_at) },
            { key: "last_used_at", header: "Last used", render: (k: any) => fmtDate(k.last_used_at) },
            { key: "revoked", header: "Status", render: (k: any) => <Badge variant={k.revoked ? "danger" : "success"}>{k.revoked ? "revoked" : "active"}</Badge> },
          ]}
          rowActions={(k: any) => (
            <Box className="flex gap-1">
              <Button size="xs" variant="ghost" onClick={async () => (await act(() => api.patch(`/system/api-keys/${k.id}`, { revoked: !k.revoked }))) && reload()}>
                {k.revoked ? "Reactivate" : "Revoke"}
              </Button>
              <DeleteButton
                question={`Delete the key "${k.name}"? Whatever uses it stops working at once.`}
                buttonProps={{ size: "xs", icon: <Trash2 className="h-3.5 w-3.5" /> }}
                onDelete={() => api.del(`/system/api-keys/${k.id}`)}
                onDeleted={() => (toast("ok", "Key deleted"), reload())}
              />
            </Box>
          )}
        />
      )}

      <Modal isOpen={open} onClose={() => setOpen(false)} size="2xl">
        <ModalHeader>New API key</ModalHeader>
        <ModalBody>
          <Box className="flex flex-col gap-4">
            <Box className="grid gap-4 md:grid-cols-2">
              <Input label="Name" value={form.name} onChange={(v) => setForm({ ...form, name: v })} placeholder="orders-backend" />
              <Input label="Expires at" type="datetime-local" value={form.expiresAt} onChange={(v) => setForm({ ...form, expiresAt: v })} />
              <Input label="IP whitelist" description="Comma-separated IPs or CIDRs; empty = any" value={form.ips} onChange={(v) => setForm({ ...form, ips: v })} placeholder="10.0.0.0/8, 203.0.113.4" />
              <Box className="grid grid-cols-2 gap-2">
                <Input label="Rate limit" type="number" value={form.max} placeholder="default" onChange={(v) => setForm({ ...form, max: v })} />
                <Input label="Window (ms)" type="number" value={form.windowMs} onChange={(v) => setForm({ ...form, windowMs: v })} />
              </Box>
            </Box>
            <Fieldset legend="Scopes">
              <Card variant="outline" roundness="lg" className="divide-y divide-border">
                {["*", ...models.map((m) => m.name)].map((m) => (
                  <Box key={m} className="flex items-center gap-4 px-3 py-2">
                    <Text size="sm" className="w-40 text-foreground">{m === "*" ? "* all models" : m}</Text>
                    {OPS.map((op) => (
                      <Checkbox key={op} label={op} checked={scopes[m]?.includes(op) ?? false} onChange={(v) => toggle(m, op, v)} />
                    ))}
                  </Box>
                ))}
              </Card>
            </Fieldset>
          </Box>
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
    </Box>
  );
}
