import { useEffect, useState } from "react";
import { FormNote, TabHeading } from "@dem-ui/core/ui";
import { Badge, Box, Button, Checkbox, Input, Paragraph, Select, Strong, Switch, Text } from "@dem-ui/core/base";
import { DataTable, DeleteButton, Modal, ModalBody, ModalFooter, ModalHeader, Tabs, TabsContent, TabsList, TabsTrigger } from "@dem-ui/core/functional";
import { ChevronRight, MailPlus, Plus, Save, ShieldCheck, ShieldOff, Trash2, UserPlus } from "lucide-react";
import { useSchema } from "../App";
import { SECTIONS, useAccess, type Section } from "../lib/access";
import { api, session } from "../lib/api";
import { CodeArea, Collapse, Copyable, fmtDate, Loading, Panel, useAction, useAsync, useToast } from "../lib/ui";

type Op = "create" | "read" | "update" | "delete";
const OPS: Op[] = ["create", "read", "update", "delete"];
const OP_LABEL: Record<Op, string> = { create: "Create", read: "Read", update: "Update", delete: "Delete" };

const LEVELS = [
  { value: "none", label: "No access" },
  { value: "read", label: "View" },
  { value: "write", label: "View and change" },
];
const SECTION_INFO: Record<Section, [string, string]> = {
  content: ["Content", "Records, drafts, comments, import and export"],
  media: ["Media", "Files and folders"],
  schema: ["Schema & APIs", "Models, components, migrations, SDK"],
  apiKeys: ["API keys", "Keys for sites and servers"],
  webhooks: ["Webhooks", "They receive every record of their model"],
  automations: ["Automations", "They act on every model"],
  apps: ["Apps", "Install, set up and connect"],
  users: ["Roles & users", "Never above one's own access"],
  settings: ["Settings", "Sign-in, storage, email, security, database"],
  backups: ["Backups", "A backup holds all the data"],
};

export function AccessPage() {
  return (
    <Box className="flex flex-col gap-6">
      <TabHeading title="Roles & users" subtitle="Who may enter this panel, and what they may do in it. The users of your sites are records of your own models." />
      <Tabs defaultValue="roles" variant="enclosed">
        <TabsList>
          <TabsTrigger value="roles">Roles</TabsTrigger>
          <TabsTrigger value="users">Users</TabsTrigger>
        </TabsList>
        <TabsContent value="roles">
          <Roles />
        </TabsContent>
        <TabsContent value="users">
          <Users />
        </TabsContent>
      </Tabs>
    </Box>
  );
}

function Roles() {
  const { data: roles, reload } = useAsync(() => api.get<any[]>("/system/roles"), []);
  const { models } = useSchema();
  const [current, setCurrent] = useState("admin");
  const edit = useAccess().canEdit("users");
  const [draft, setDraft] = useState<any>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [newRole, setNewRole] = useState("");
  const act = useAction();
  const toast = useToast();

  useEffect(() => {
    const r = roles?.find((x) => x.name === current);
    if (r) setDraft(structuredClone(r));
  }, [roles, current]);

  if (!roles || !draft) return <Loading />;
  const isAdminRole = draft.name === "admin";
  const isPublic = draft.name === "public";
  const custom = draft.panel?.content === "custom";
  const perms = draft.permissions as Record<string, any>;
  const setPerm = (model: string, patch: any) => setDraft((d: any) => ({ ...d, permissions: { ...d.permissions, [model]: { ...(d.permissions[model] ?? {}), ...patch } } }));
  const toggle = (model: string, op: Op, on: boolean) => setPerm(model, { [op]: on ? (perms[model]?.[op] && perms[model][op] !== true ? perms[model][op] : true) : false });

  return (
    <Box className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)]">
      <Panel title="Roles">
        <Box className="-mx-2 flex flex-col gap-0.5">
          {roles.map((r) => (
            <Button key={r.name} variant="nav" size="row" aria-current={r.name === current || undefined} onClick={() => setCurrent(r.name)} icon={<ShieldCheck className="h-3.5 w-3.5" />}>
              {r.name}
            </Button>
          ))}
        </Box>
        <Box className={edit ? "mt-4 flex items-center gap-2" : "hidden"}>
          <Input size="sm" placeholder="new-role" value={newRole} onChange={(v) => setNewRole(v.replace(/[^a-z0-9_-]/gi, ""))} />
          <Button size="icon-sm" variant="secondary" aria-label="Add role" disabled={!newRole} icon={<Plus className="h-4 w-4" />} onClick={async () => {
            if (await act(() => api.put(`/system/roles/${newRole}`, { description: "", permissions: {}, panel: {} }), "Role created: choose what it may open")) {
              await reload();
              setCurrent(newRole);
              setNewRole("");
            }
          }} />
        </Box>
      </Panel>

      <Box className="flex flex-col gap-4">
        <Panel
          title={`Role ${draft.name}`}
          subtitle={isAdminRole ? "Full access: not configurable." : isPublic ? "API requests with no key, from anyone. It cannot be given to a person." : "People with this role can open the sections below."}
          actions={
            !isAdminRole && edit && (
              <Box className="flex gap-2">
                {!isPublic && (
                  <DeleteButton question={`Delete the role "${draft.name}"?`} buttonProps={{ size: "sm" }} onDelete={() => api.del(`/system/roles/${draft.name}`)} onDeleted={() => (toast("ok", "Role deleted"), setCurrent("admin"), reload())}>
                    Delete
                  </DeleteButton>
                )}
                <Button size="sm" icon={<Save className="h-4 w-4" />} onClick={async () => (await act(() => api.put(`/system/roles/${draft.name}`, draft), "Role saved")) && reload()}>
                  Save
                </Button>
              </Box>
            )
          }
        >
          <Box className="grid items-end gap-4 sm:grid-cols-2 2xl:grid-cols-3">
            <Input label="Description" value={draft.description ?? ""} disabled={isAdminRole} onChange={(v) => setDraft({ ...draft, description: v })} />
            <Input label="Rate limit (req.)" type="number" disabled={isAdminRole} value={draft.rate_limit?.max ? String(draft.rate_limit.max) : ""} placeholder="default" onChange={(v) => setDraft({ ...draft, rate_limit: v ? { windowMs: draft.rate_limit?.windowMs ?? 60000, max: Number(v) } : null })} />
            <Input label="Window (ms)" type="number" disabled={isAdminRole || !draft.rate_limit} value={String(draft.rate_limit?.windowMs ?? 60000)} onChange={(v) => setDraft({ ...draft, rate_limit: { ...draft.rate_limit, windowMs: Number(v) } })} />
          </Box>
        </Panel>

        {!isAdminRole && !isPublic && (
          <Panel title="Panel access" subtitle="What people with this role may open, section by section">
            <Box className="grid gap-x-8 gap-y-4 xl:grid-cols-2">
              {SECTIONS.map((section) => (
                <Box key={section} className="flex items-center gap-4">
                  <Box className="min-w-0 flex-1">
                    <Text as="div" size="sm" weight="medium" className="text-foreground">
                      {SECTION_INFO[section][0]}
                    </Text>
                    <Text as="div" size="xs" isMuted>
                      {SECTION_INFO[section][1]}
                    </Text>
                  </Box>
                  <Box className="w-44 shrink-0">
                    <Select
                      size="sm"
                      aria-label={SECTION_INFO[section][0]}
                      value={draft.panel?.[section] ?? "none"}
                      options={section === "content" ? [...LEVELS, { value: "custom", label: "Model by model" }] : LEVELS}
                      onChange={(v) => setDraft((d: any) => ({ ...d, panel: { ...d.panel, [section]: v } }))}
                    />
                  </Box>
                </Box>
              ))}
            </Box>
          </Panel>
        )}

        {(isPublic || custom) && (
          <Panel title="Model permissions" subtitle={`Expand a model for row filters, presets and field permissions · a dot marks a filtered operation${custom ? " · variables: $user.id, $user.email, $user.role, $now" : ""}`}>
            <Box className="overflow-x-auto">
              <Text as="div" size="sm" className="min-w-[420px]">
                <Box className={`${GRID} border-b border-border pb-2 text-xs font-medium tracking-wide text-foreground-muted uppercase`}>
                  <Text>Model</Text>
                  {OPS.map((op) => (
                    <Text key={op} align="center">
                      {OP_LABEL[op]}
                    </Text>
                  ))}
                  <Text />
                </Box>
                {["*", ...models.map((m) => m.name)].map((name) => {
                  const p = perms[name] ?? {};
                  const model = models.find((m) => m.name === name);
                  const open = expanded === name;
                  return (
                    <Box key={name} className={`border-b border-border/60 transition-colors ${open ? "bg-white/[0.03]" : ""}`}>
                      <Box className={`${GRID} h-12 rounded-control hover:bg-white/[0.03]`}>
                        <Button variant="text" size="text" className="shrink justify-start truncate text-sm [font-weight:500] text-foreground" onClick={() => setExpanded(open ? null : name)}>
                          {name === "*" ? <Text isMuted>* all models</Text> : name}
                        </Button>
                        {OPS.map((op) => {
                          const rls = p[op] && p[op] !== true && (p[op].filter || p[op].presets);
                          return (
                            <Box key={op} className="relative flex justify-center">
                              <Checkbox aria-label={`${name} ${op}`} checked={!!p[op]} onChange={(v) => toggle(name, op, v)} />
                              {rls && <Text title={op === "create" ? "Create presets" : "RLS filter"} className="pointer-events-none absolute top-1/2 left-1/2 ml-4 h-2 w-2 -translate-y-1/2 rounded-full bg-accent shadow-[0_0_8px_rgb(139_140_248/0.8)]" />}
                            </Box>
                          );
                        })}
                        <Button variant="text" size="text" className="justify-end" aria-label="Details" aria-expanded={open} onClick={() => setExpanded(open ? null : name)} icon={<ChevronRight className={`h-4 w-4 transition-transform duration-300 ${open ? "rotate-90" : ""}`} />} />
                      </Box>
                      <Collapse open={open} className="px-3 pt-1 pb-4">
                        <PermissionDetail perm={p} fields={model ? [...model.fields.map((f) => f.name), ...model.relations.filter((r) => r.type === "belongsTo").map((r) => r.foreignKey!)] : []} onChange={(np) => setDraft((d: any) => ({ ...d, permissions: { ...d.permissions, [name]: np } }))} />
                      </Collapse>
                    </Box>
                  );
                })}
              </Text>
            </Box>
          </Panel>
        )}
      </Box>
    </Box>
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
    <Box className="flex flex-col gap-4">
      <Box className="grid gap-4 md:grid-cols-2">
        {(["read", "update", "delete", "create"] as Op[]).map((op) => (
          <CodeArea
            key={op}
            label={
              <Text size="xs">
              {op === "create" ? "Create presets" : `RLS filter · ${OP_LABEL[op]}`} {!perm[op] && <Text isMuted>(operation not allowed)</Text>}
              </Text>
            }
            rows={3} value={texts[op]} onChange={(t) => apply(op, t)} placeholder={op === "create" ? '{ "owner_id": "$user.id" }' : '{ "owner_id": { "_eq": "$user.id" } }'} />
        ))}
      </Box>
      {err && <Paragraph size="xs" className="text-danger">{err}</Paragraph>}
      {fields.length > 0 && (
        <Box className="grid gap-4 md:grid-cols-2">
          <Select multiple label="Hidden fields (read)" value={perm.fields?.hidden ?? []} onChange={(v) => onChange({ ...perm, fields: { ...perm.fields, hidden: v } })} options={fields.map((f) => ({ value: f, label: f }))} placeholder="None" />
          <Select multiple label="Read-only fields (write)" value={perm.fields?.readonly ?? []} onChange={(v) => onChange({ ...perm, fields: { ...perm.fields, readonly: v } })} options={fields.map((f) => ({ value: f, label: f }))} placeholder="None" />
        </Box>
      )}
    </Box>
  );
}

function Users() {
  const { data, reload } = useAsync(() => api.get<any[]>("/system/users"), []);
  const { data: roles } = useAsync(() => api.get<any[]>("/system/roles"), []);
  const [creating, setCreating] = useState(false);
  const [inviting, setInviting] = useState(false);
  const edit = useAccess().canEdit("users");
  const me = session.get()?.user.email;
  const [invite, setInvite] = useState({ email: "", role: "" });
  const [inviteResult, setInviteResult] = useState<{ email: string; link: string; emailed: boolean; emailError?: string } | null>(null);
  const [form, setForm] = useState({ email: "", password: "", role: "" });
  const act = useAction();
  const toast = useToast();
  // "public" stands for anonymous API requests, not for a person.
  const roleOptions = (roles ?? []).filter((r) => r.name !== "public").map((r) => ({ value: r.name, label: r.name }));
  return (
    <Box className="flex flex-col gap-4">
      <Box className={edit ? "flex justify-end gap-2" : "hidden"}>
        <Button size="sm" variant="secondary" icon={<UserPlus className="h-4 w-4" />} onClick={() => setCreating(true)}>
          New user
        </Button>
        <Button size="sm" icon={<MailPlus className="h-4 w-4" />} onClick={() => setInviting(true)}>
          Invite
        </Button>
      </Box>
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
              <Text className="flex items-center gap-2">
                {u.email}
                {u.invite_pending && (
                  <Badge variant="warning" title={`Invited ${fmtDate(u.invited_at)}`}>
                    invited
                  </Badge>
                )}
              </Text>
            ),
          },
          { key: "role", header: "Role", render: (u: any) => <Box className="w-44"><Select size="sm" aria-label={`Role of ${u.email}`} disabled={!edit || u.email === me} value={u.role} options={roleOptions} onChange={async (v) => (await act(() => api.patch(`/system/users/${u.id}`, { role: v }), "Role updated")) && reload()} /></Box> },
          { key: "provider", header: "Provider", render: (u: any) => <Badge>{u.provider ?? "local"}</Badge> },
          { key: "two_factor_method", header: "2FA", render: (u: any) => (u.two_factor_method ? <Badge variant="success">{u.two_factor_method === "totp" ? "app" : "email"}</Badge> : <Text isMuted>off</Text>) },
          { key: "last_login_at", header: "Last login", render: (u: any) => fmtDate(u.last_login_at) },
          { key: "disabled", header: "Active", render: (u: any) => <Switch size="sm" disabled={!edit || u.email === me} checked={!u.disabled} onChange={async (v) => (await act(() => api.patch(`/system/users/${u.id}`, { disabled: !v }))) && reload()} aria-label="Active" /> },
        ]}
        rowActions={!edit ? undefined : (u: any) => (
          <Box className="flex items-center gap-1">
            {u.two_factor_method && (
              <DeleteButton
                title="Reset two-factor authentication?"
                question={`${u.email} loses the second factor (for a lost device) and is signed out everywhere.`}
                detail="They must enrol again if two-factor authentication is required."
                confirmLabel="Reset"
                buttonProps={{ size: "xs", "aria-label": "Reset 2FA", title: "Reset 2FA", icon: <ShieldOff className="h-3.5 w-3.5" /> }}
                onDelete={() => api.post(`/system/users/${u.id}/2fa/reset`)}
                onDeleted={() => (toast("ok", "2FA reset · user signed out"), reload())}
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
            <DeleteButton question={`Delete ${u.email}?`} buttonProps={{ size: "xs", icon: <Trash2 className="h-3.5 w-3.5" /> }} onDelete={() => api.del(`/system/users/${u.id}`)} onDeleted={() => (toast("ok", "User deleted"), reload())} />
          </Box>
        )}
      />
      <Modal isOpen={inviting} onClose={() => setInviting(false)} size="md">
        <ModalHeader>Invite a user</ModalHeader>
        <ModalBody>
          <Box className="flex flex-col gap-4">
            <Input label="Email" type="email" value={invite.email} onChange={(v) => setInvite({ ...invite, email: v })} autoFocus />
            <Select label="Role" placeholder="Choose…" value={invite.role} options={roleOptions} onChange={(v) => setInvite({ ...invite, role: v })} />
            <Paragraph size="xs" isMuted>They get an email with a link (valid 7 days) to choose their password. Without email configured you get the link to send yourself.</Paragraph>
          </Box>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setInviting(false)}>
            Cancel
          </Button>
          <Button
            icon={<MailPlus className="h-4 w-4" />}
            disabled={!invite.email.trim() || !invite.role}
            onClick={async () => {
              const r = await act(() => api.post("/system/users/invite", invite));
              if (r) {
                setInviting(false);
                setInvite({ email: "", role: "" });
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
          <Box className="flex flex-col gap-3 text-sm">
            {inviteResult?.emailed ? (
              <Text as="div" isMuted>
                An email is on its way to <Strong className="text-foreground">{inviteResult.email}</Strong>. You can also share the link below.
              </Text>
            ) : (
              <FormNote tone="warning">
                {inviteResult?.emailError ?? "The email could not be sent."} Link for <Strong>{inviteResult?.email}</Strong>:
              </FormNote>
            )}
            <Copyable value={inviteResult?.link ?? ""} />
            <Paragraph size="xs" isMuted>Anyone with the link can set the password: share it only with this person. It works once and expires in 7 days.</Paragraph>
          </Box>
        </ModalBody>
        <ModalFooter>
          <Button onClick={() => setInviteResult(null)}>Done</Button>
        </ModalFooter>
      </Modal>
      <Modal isOpen={creating} onClose={() => setCreating(false)} size="md">
        <ModalHeader>New user</ModalHeader>
        <ModalBody>
          <Box className="flex flex-col gap-4">
            <Input label="Email" type="email" value={form.email} onChange={(v) => setForm({ ...form, email: v })} />
            <Input label="Password (min 8)" type="password" value={form.password} onChange={(v) => setForm({ ...form, password: v })} />
            <Select label="Role" placeholder="Choose…" value={form.role} options={roleOptions} onChange={(v) => setForm({ ...form, role: v })} />
          </Box>
        </ModalBody>
        <ModalFooter>
          <Button variant="secondary" onClick={() => setCreating(false)}>
            Cancel
          </Button>
          <Button disabled={!form.email || !form.password || !form.role} onClick={async () => {
            if (await act(() => api.post("/system/users", form), "User created")) {
              setCreating(false);
              setForm({ email: "", password: "", role: "" });
              reload();
            }
          }}>
            Create
          </Button>
        </ModalFooter>
      </Modal>
    </Box>
  );
}
