import { useEffect, useState } from "react";
import { TabHeading } from "@dem-ui/core/ui";
import { Badge, Button, Checkbox, Input, Select, Switch } from "@dem-ui/core/base";
import { DataTable, Modal, ModalBody, ModalFooter, ModalHeader, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { ChevronRight, Copy, MailPlus, Plus, Save, ShieldCheck, ShieldOff, Trash2, UserPlus } from "lucide-react";
import { useSchema } from "../App";
import { api } from "../lib/api";
import { CodeArea, Collapse, fmtDate, Panel, useAction, useAsync } from "../lib/ui";

type Op = "create" | "read" | "update" | "delete";
const OPS: Op[] = ["create", "read", "update", "delete"];
const OP_LABEL: Record<Op, string> = { create: "Create", read: "Read", update: "Update", delete: "Delete" };

export function AccessPage() {
  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Roles & users" subtitle="Per-model RBAC, Row-Level Security and field permissions" />
      <Tabs defaultValue="roles" variant="enclosed">
        <TabsList>
          <TabsTrigger value="roles">Roles & permissions</TabsTrigger>
          <TabsTrigger value="users">Users</TabsTrigger>
        </TabsList>
        <TabsContent value="roles">
          <div className="pt-5">
            <Roles />
          </div>
        </TabsContent>
        <TabsContent value="users">
          <div className="pt-5">
            <Users />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Roles() {
  const { data: roles, reload } = useAsync(() => api.get<any[]>("/system/roles"), []);
  const { models } = useSchema();
  const [current, setCurrent] = useState("authenticated");
  const [draft, setDraft] = useState<any>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [newRole, setNewRole] = useState("");
  const act = useAction();

  useEffect(() => {
    const r = roles?.find((x) => x.name === current);
    if (r) setDraft(structuredClone(r));
  }, [roles, current]);

  if (!roles || !draft) return <div className="text-foreground-muted">Loading…</div>;
  const isAdminRole = draft.name === "admin";
  const perms = draft.permissions as Record<string, any>;
  const setPerm = (model: string, patch: any) => setDraft((d: any) => ({ ...d, permissions: { ...d.permissions, [model]: { ...(d.permissions[model] ?? {}), ...patch } } }));
  const toggle = (model: string, op: Op, on: boolean) => setPerm(model, { [op]: on ? (perms[model]?.[op] && perms[model][op] !== true ? perms[model][op] : true) : false });

  return (
    <div className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)]">
      <Panel title="Roles">
        <div className="-mx-2 flex flex-col gap-0.5">
          {roles.map((r) => (
            <button key={r.name} onClick={() => setCurrent(r.name)} className={`flex items-center gap-2 rounded-control px-2 py-1.5 text-left text-sm ${r.name === current ? "bg-white/10 text-foreground" : "text-foreground-muted hover:bg-white/5"}`}>
              <ShieldCheck className="h-3.5 w-3.5" />
              {r.name}
            </button>
          ))}
        </div>
        <div className="mt-4 flex items-center gap-2">
          <Input size="sm" placeholder="new-role" value={newRole} onChange={(v) => setNewRole(v.replace(/[^a-z0-9_-]/gi, ""))} />
          <Button size="icon" variant="secondary" aria-label="Add role" className="h-(--ui-control-sm) w-(--ui-control-sm)" disabled={!newRole} icon={<Plus className="h-4 w-4" />} onClick={async () => {
            if (await act(() => api.put(`/system/roles/${newRole}`, { description: "", permissions: {} }), "Role created")) {
              await reload();
              setCurrent(newRole);
              setNewRole("");
            }
          }} />
        </div>
      </Panel>

      <div className="flex flex-col gap-4">
        <Panel
          title={`Role ${draft.name}`}
          subtitle={isAdminRole ? "Full access: not configurable." : "Filter variables: $user.id, $user.email, $user.role, $now"}
          actions={
            !isAdminRole && (
              <div className="flex gap-2">
                {!["authenticated", "public"].includes(draft.name) && (
                  <Button size="sm" variant="ghost" icon={<Trash2 className="h-4 w-4" />} onClick={async () => (await act(() => api.del(`/system/roles/${draft.name}`), "Role deleted")) && (setCurrent("authenticated"), reload())}>
                    Delete
                  </Button>
                )}
                <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={async () => (await act(() => api.put(`/system/roles/${draft.name}`, draft), "Permissions saved")) && reload()}>
                  Save
                </Button>
              </div>
            )
          }
        >
          <div className="grid items-end gap-4 sm:grid-cols-2 2xl:grid-cols-3">
            <Input label="Description" value={draft.description ?? ""} disabled={isAdminRole} onChange={(v) => setDraft({ ...draft, description: v })} />
            <Input label="Rate limit (req.)" type="number" disabled={isAdminRole} value={draft.rate_limit?.max ? String(draft.rate_limit.max) : ""} placeholder="default" onChange={(v) => setDraft({ ...draft, rate_limit: v ? { windowMs: draft.rate_limit?.windowMs ?? 60000, max: Number(v) } : null })} />
            <Input label="Window (ms)" type="number" disabled={isAdminRole || !draft.rate_limit} value={String(draft.rate_limit?.windowMs ?? 60000)} onChange={(v) => setDraft({ ...draft, rate_limit: { ...draft.rate_limit, windowMs: Number(v) } })} />
          </div>
        </Panel>

        {!isAdminRole && (
          <Panel title="Model permissions" subtitle="Expand a model for RLS filters, presets and field permissions · a dot marks a filtered operation">
            <div className="overflow-x-auto">
              <div className="min-w-[420px] text-sm">
                <div className={`${GRID} border-b border-border pb-2 text-xs font-medium tracking-wide text-foreground-muted uppercase`}>
                  <span>Model</span>
                  {OPS.map((op) => (
                    <span key={op} className="text-center">
                      {OP_LABEL[op]}
                    </span>
                  ))}
                  <span />
                </div>
                {["*", ...models.map((m) => m.name)].map((name) => {
                  const p = perms[name] ?? {};
                  const model = models.find((m) => m.name === name);
                  const open = expanded === name;
                  return (
                    <div key={name} className={`border-b border-border/60 transition-colors ${open ? "bg-white/[0.03]" : ""}`}>
                      <div className={`${GRID} h-12 rounded-control hover:bg-white/[0.03]`}>
                        <button className="truncate text-left font-medium text-foreground" onClick={() => setExpanded(open ? null : name)}>
                          {name === "*" ? <span className="text-foreground-muted">* all models</span> : name}
                        </button>
                        {OPS.map((op) => {
                          const rls = p[op] && p[op] !== true && (p[op].filter || p[op].presets);
                          return (
                            <div key={op} className="relative flex justify-center">
                              <Checkbox aria-label={`${name} ${op}`} checked={!!p[op]} onChange={(v) => toggle(name, op, v)} />
                              {rls && <span title={op === "create" ? "Create presets" : "RLS filter"} className="pointer-events-none absolute top-1/2 left-1/2 ml-4 h-2 w-2 -translate-y-1/2 rounded-full bg-accent shadow-[0_0_8px_rgb(139_140_248/0.8)]" />}
                            </div>
                          );
                        })}
                        <button className="flex justify-end text-foreground-muted hover:text-foreground" onClick={() => setExpanded(open ? null : name)} aria-label="Details" aria-expanded={open}>
                          <ChevronRight className={`h-4 w-4 transition-transform duration-300 ${open ? "rotate-90" : ""}`} />
                        </button>
                      </div>
                      <Collapse open={open} className="px-3 pt-1 pb-4">
                        <PermissionDetail perm={p} fields={model ? [...model.fields.map((f) => f.name), ...model.relations.filter((r) => r.type === "belongsTo").map((r) => r.foreignKey!)] : []} onChange={(np) => setDraft((d: any) => ({ ...d, permissions: { ...d.permissions, [name]: np } }))} />
                      </Collapse>
                    </div>
                  );
                })}
              </div>
            </div>
          </Panel>
        )}
      </div>
    </div>
  );
}

/** Model name · 4 operations · chevron: fixed tracks so opening a row never reflows the columns. */
const GRID = "grid grid-cols-[minmax(110px,1fr)_repeat(4,minmax(56px,88px))_24px] items-center gap-1 px-3";

function PermissionDetail({ perm, fields, onChange }: { perm: any; fields: string[]; onChange: (p: any) => void }) {
  const [texts, setTexts] = useState<Record<string, string>>(() => ({
    read: JSON.stringify(perm.read?.filter ?? {}, null, 2),
    update: JSON.stringify(perm.update?.filter ?? {}, null, 2),
    delete: JSON.stringify(perm.delete?.filter ?? {}, null, 2),
    create: JSON.stringify(perm.create?.presets ?? {}, null, 2),
  }));
  const [err, setErr] = useState<string>();
  const apply = (op: Op, text: string) => {
    setTexts((t) => ({ ...t, [op]: text }));
    try {
      const v = JSON.parse(text || "{}");
      setErr(undefined);
      if (!perm[op]) return;
      const key = op === "create" ? "presets" : "filter";
      const empty = !Object.keys(v).length;
      onChange({ ...perm, [op]: empty ? true : { [key]: v } });
    } catch {
      setErr(`Invalid JSON in ${op}`);
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        {(["read", "update", "delete", "create"] as Op[]).map((op) => (
          <div key={op} className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-foreground">
              {op === "create" ? "Create presets" : `RLS filter · ${OP_LABEL[op]}`} {!perm[op] && <span className="text-foreground-muted">(operation not allowed)</span>}
            </span>
            <CodeArea rows={3} value={texts[op]} onChange={(t) => apply(op, t)} placeholder={op === "create" ? '{ "owner_id": "$user.id" }' : '{ "owner_id": { "_eq": "$user.id" } }'} />
          </div>
        ))}
      </div>
      {err && <div className="text-xs text-danger">{err}</div>}
      {fields.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2">
          <Select multiple label="Hidden fields (read)" value={perm.fields?.hidden ?? []} onChange={(v) => onChange({ ...perm, fields: { ...perm.fields, hidden: v } })} options={fields.map((f) => ({ value: f, label: f }))} placeholder="None" />
          <Select multiple label="Read-only fields (write)" value={perm.fields?.readonly ?? []} onChange={(v) => onChange({ ...perm, fields: { ...perm.fields, readonly: v } })} options={fields.map((f) => ({ value: f, label: f }))} placeholder="None" />
        </div>
      )}
    </div>
  );
}

function Users() {
  const { data, reload } = useAsync(() => api.get<any[]>("/system/users"), []);
  const { data: roles } = useAsync(() => api.get<any[]>("/system/roles"), []);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [invite, setInvite] = useState({ email: "", role: "authenticated" });
  const [inviteResult, setInviteResult] = useState<{ email: string; link: string; emailed: boolean; emailError?: string } | null>(null);
  const [form, setForm] = useState({ email: "", password: "", role: "authenticated" });
  const act = useAction();
  const roleOptions = (roles ?? []).map((r) => ({ value: r.name, label: r.name }));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="secondary" icon={<UserPlus className="h-4 w-4" />} onClick={() => setCreating(true)}>
          New user
        </Button>
        <Button size="sm" icon={<MailPlus className="h-4 w-4" />} onClick={() => setInviting(true)}>
          Invite
        </Button>
      </div>
      <DataTable
        data={data ?? []}
        keyExtractor={(u: any) => String(u.id)}
        density="compact"
        columns={[
          { key: "id", header: "id", className: "w-12 text-foreground-muted" },
          {
            key: "email",
            header: "Email",
            render: (u: any) => (
              <span className="flex items-center gap-2">
                {u.email}
                {u.invite_pending && (
                  <Badge size="sm" variant="warning" title={`Invited ${fmtDate(u.invited_at)}`}>
                    invited
                  </Badge>
                )}
              </span>
            ),
          },
          { key: "role", header: "Role", render: (u: any) => <div className="w-44"><Select size="sm" value={u.role} options={roleOptions} onChange={async (v) => (await act(() => api.patch(`/system/users/${u.id}`, { role: v }), "Role updated")) && reload()} /></div> },
          { key: "provider", header: "Provider", render: (u: any) => <Badge size="sm">{u.provider ?? "local"}</Badge> },
          { key: "two_factor_method", header: "2FA", render: (u: any) => (u.two_factor_method ? <Badge size="sm" variant="success">{u.two_factor_method === "totp" ? "app" : "email"}</Badge> : <span className="text-foreground-muted">off</span>) },
          { key: "last_login_at", header: "Last login", render: (u: any) => fmtDate(u.last_login_at) },
          { key: "disabled", header: "Active", render: (u: any) => <Switch size="sm" checked={!u.disabled} onChange={async (v) => (await act(() => api.patch(`/system/users/${u.id}`, { disabled: !v }))) && reload()} aria-label="Active" /> },
        ]}
        rowActions={(u: any) => (
          <div className="flex items-center gap-1">
            {u.two_factor_method && (
              <Button
                size="xs"
                variant="ghost"
                icon={<ShieldOff className="h-3.5 w-3.5" />}
                aria-label="Reset 2FA"
                title="Reset 2FA (lost device): removes the user's second factor and signs them out everywhere"
                onClick={async () => confirm(`Reset two-factor authentication for ${u.email}? They will be signed out and must enrol again if 2FA is required.`) && (await act(() => api.post(`/system/users/${u.id}/2fa/reset`), "2FA reset · user signed out")) && reload()}
              />
            )}
            {u.invite_pending && (
              <Button
                size="xs"
                variant="ghost"
                icon={<MailPlus className="h-3.5 w-3.5" />}
                aria-label="Send the invitation again"
                title="Send the invitation again (new link, the old one stops working)"
                onClick={async () => {
                  const r = await act(() => api.post(`/system/users/${u.id}/invite`));
                  if (r) setInviteResult(r);
                }}
              />
            )}
            <Button size="xs" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} aria-label="Delete" onClick={async () => (await act(() => api.del(`/system/users/${u.id}`), "User deleted")) && reload()} />
          </div>
        )}
      />
      <Modal isOpen={inviting} onClose={() => setInviting(false)} size="md">
        <ModalHeader>Invite a user</ModalHeader>
        <ModalBody>
          <div className="flex flex-col gap-4">
            <Input label="Email" type="email" value={invite.email} onChange={(v) => setInvite({ ...invite, email: v })} autoFocus />
            <Select label="Role" value={invite.role} options={roleOptions} onChange={(v) => setInvite({ ...invite, role: v })} />
            <div className="text-xs text-foreground-muted">They get an email with a link (valid 7 days) to choose their password. Without email configured you get the link to send yourself.</div>
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setInviting(false)}>
            Cancel
          </Button>
          <Button
            icon={<MailPlus className="h-4 w-4" />}
            disabled={!invite.email.trim()}
            onClick={async () => {
              const r = await act(() => api.post("/system/users/invite", invite));
              if (r) {
                setInviting(false);
                setInvite({ email: "", role: "authenticated" });
                setInviteResult(r);
                reload();
              }
            }}
          >
            Send invitation
          </Button>
        </ModalFooter>
      </Modal>
      <Modal isOpen={!!inviteResult} onClose={() => setInviteResult(null)} size="lg">
        <ModalHeader>{inviteResult?.emailed ? "Invitation sent" : "Invitation link"}</ModalHeader>
        <ModalBody>
          <div className="flex flex-col gap-3 text-sm">
            {inviteResult?.emailed ? (
              <div className="text-foreground-muted">
                An email is on its way to <strong className="text-foreground">{inviteResult.email}</strong>. You can also share the link below.
              </div>
            ) : (
              <div className="rounded-control border border-warning/40 bg-warning/10 px-3 py-2 text-foreground">
                {inviteResult?.emailError ?? "The email could not be sent."} Link for <strong>{inviteResult?.email}</strong>:
              </div>
            )}
            <div className="flex items-center gap-2">
              <code className="sr-code min-w-0 flex-1 truncate rounded-control border border-border bg-black/30 px-2.5 py-2 text-xs">{inviteResult?.link}</code>
              <Button size="sm" variant="secondary" icon={<Copy className="h-4 w-4" />} onClick={() => act(() => navigator.clipboard.writeText(inviteResult!.link), "Link copied")}>
                Copy
              </Button>
            </div>
            <div className="text-xs text-foreground-muted">Anyone with the link can set the password: share it only with this person. It works once and expires in 7 days.</div>
          </div>
        </ModalBody>
        <ModalFooter>
          <Button onClick={() => setInviteResult(null)}>Done</Button>
        </ModalFooter>
      </Modal>
      <Modal isOpen={creating} onClose={() => setCreating(false)} size="md">
        <ModalHeader>New user</ModalHeader>
        <ModalBody>
          <div className="flex flex-col gap-4">
            <Input label="Email" type="email" value={form.email} onChange={(v) => setForm({ ...form, email: v })} />
            <Input label="Password (min 8)" type="password" value={form.password} onChange={(v) => setForm({ ...form, password: v })} />
            <Select label="Role" value={form.role} options={roleOptions} onChange={(v) => setForm({ ...form, role: v })} />
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setCreating(false)}>
            Cancel
          </Button>
          <Button onClick={async () => {
            if (await act(() => api.post("/system/users", form), "User created")) {
              setCreating(false);
              setForm({ email: "", password: "", role: "authenticated" });
              reload();
            }
          }}>
            Create
          </Button>
        </ModalFooter>
      </Modal>
    </div>
  );
}
