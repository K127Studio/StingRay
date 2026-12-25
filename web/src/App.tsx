import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { AdminShell, LoginForm } from "@dem-ui/core/ui";
import { Badge, Box, Button, Text } from "@dem-ui/core/base";
import { Blocks, Boxes, ClipboardCheck, Code2, Database, FileClock, Gauge, Image as ImageIcon, KeyRound, LogOut, Settings, ShieldCheck, Table2, Webhook, Workflow } from "lucide-react";
import { api, session, type ComponentDef, type ModelDef, type PaginationSettings, type Session } from "./lib/api";
import { match, navigate, usePath } from "./lib/router";
import { Logo } from "./components/Logo";
import { FacingLogo, MantaOverlay } from "./components/Manta";
import { TwoFactorStep, type TwoFactorStepData } from "./lib/twofactor";
import { Dashboard } from "./pages/Dashboard";
import { SchemaPage } from "./pages/Schema";
import { ContentPage, ContentIndex } from "./pages/Content";
import { AccessPage } from "./pages/Access";
import { ApiKeysPage } from "./pages/ApiKeys";
import { WebhooksPage } from "./pages/Webhooks";
import { MediaPage } from "./pages/Media";
import { AcceptInvite } from "./pages/AcceptInvite";
import { AutomationsPage } from "./pages/Automations";
import { AppPage, AppsPage } from "./pages/Apps";
import { ReviewPage } from "./pages/Review";
import { ExplorerPage } from "./pages/Explorer";
import { MigrationsPage } from "./pages/Migrations";
import { SettingsPage } from "./pages/Settings";

interface PaginationInfo {
  global: PaginationSettings;
  builtin: PaginationSettings;
  hardMax: number;
}
interface SchemaCtx {
  models: ModelDef[];
  components: ComponentDef[];
  pagination?: PaginationInfo;
  reload: () => Promise<void>;
}
const SchemaContext = createContext<SchemaCtx>({ models: [], components: [], reload: async () => {} });
export const useSchema = () => useContext(SchemaContext);

export { Logo } from "./components/Logo";

function useSession() {
  const [s, setS] = useState<Session | null>(session.get());
  useEffect(() => {
    const on = () => setS(session.get());
    window.addEventListener("stingray:session", on);
    return () => window.removeEventListener("stingray:session", on);
  }, []);
  return s;
}

function Login() {
  const [step, setStep] = useState<TwoFactorStepData | null>(null);
  const finish = (s: Session) => {
    if (s.user.role !== "admin") throw new Error("This account is not an administrator.");
    session.set(s);
  };
  // OAuth redirects land here with tokens, or a two-factor step, in the fragment.
  useEffect(() => {
    const h = new URLSearchParams(window.location.hash.slice(1));
    const at = h.get("access_token");
    const rt = h.get("refresh_token");
    const tf = h.get("two_factor");
    if (at || tf) history.replaceState(null, "", window.location.pathname);
    if (tf) {
      try {
        setStep(JSON.parse(tf));
      } catch {
        // A broken fragment: back to the normal sign-in.
      }
    } else if (at && rt) {
      session.set({ accessToken: at, refreshToken: rt, user: { id: 0, email: "", role: "" } });
      api.get("/auth/me").then((me) => session.set({ accessToken: at, refreshToken: rt, user: me.user }));
    }
  }, []);
  if (step) return <TwoFactorStep step={step} logo={<Logo />} onCancel={() => setStep(null)} onSession={(s) => finish(s)} />;
  return (
    <LoginForm
      logo={<Logo />}
      title="Admin panel"
      subtitle="Sign in with an administrator account."
      onSubmit={async ({ email, password }) => {
        const res = await api.post<any>("/auth/login", { email, password });
        if (res.twoFactorRequired) return setStep(res);
        finish(res);
      }}
    />
  );
}

const routes: [string, (p: Record<string, string>) => ReactNode][] = [
  ["/", () => <Dashboard />],
  ["/schema", () => <SchemaPage />],
  ["/schema/:model", (p) => <SchemaPage selected={p.model} />],
  ["/content", () => <ContentIndex />],
  ["/content/:model", (p) => <ContentPage key={p.model} model={p.model} />],
  ["/access", () => <AccessPage />],
  ["/api-keys", () => <ApiKeysPage />],
  ["/webhooks", () => <WebhooksPage />],
  ["/media", () => <MediaPage />],
  ["/automations", () => <AutomationsPage />],
  ["/apps", () => <AppsPage />],
  ["/apps/:id", (p) => <AppPage key={p.id} id={p.id} />],
  ["/review", () => <ReviewPage />],
  ["/explorer", () => <ExplorerPage />],
  ["/migrations", () => <MigrationsPage />],
  ["/settings", () => <SettingsPage />],
];

export function App() {
  const s = useSession();
  const path = usePath();
  const [schema, setSchema] = useState<{ models: ModelDef[]; components: ComponentDef[]; env?: string; pagination?: PaginationInfo }>({ models: [], components: [] });
  const reload = async () => setSchema(await api.get("/system/models"));

  useEffect(() => {
    if (s?.user.role === "admin") reload().catch(() => {});
  }, [s?.accessToken]);

  // Invitation links work signed out (and for invited non-admins).
  if (path === "/accept-invite") return <AcceptInvite />;
  if (!s || s.user.role !== "admin") return <Login />;

  let page: ReactNode = null;
  for (const [pattern, render] of routes) {
    const params = match(pattern, path);
    if (params) {
      page = render(params);
      break;
    }
  }
  if (!page) page = <Dashboard />;

  const items = [
    { name: "Dashboard", href: "/", icon: Gauge },
    { name: "Content", href: "/content", icon: Table2 },
    { name: "Review", href: "/review", icon: ClipboardCheck },
    { name: "Schema", href: "/schema", icon: Boxes },
    { name: "API Explorer", href: "/explorer", icon: Code2 },
    { name: "Roles & Users", href: "/access", icon: ShieldCheck },
    { name: "API Keys", href: "/api-keys", icon: KeyRound },
    { name: "Webhooks", href: "/webhooks", icon: Webhook },
    { name: "Automations", href: "/automations", icon: Workflow },
    { name: "Apps", href: "/apps", icon: Blocks },
    { name: "Media", href: "/media", icon: ImageIcon },
    { name: "Migrations", href: "/migrations", icon: FileClock },
    { name: "Settings", href: "/settings", icon: Settings },
  ];

  return (
    <SchemaContext.Provider value={{ ...schema, reload }}>
      <AdminShell
        sidebar={{
          items,
          pathname: path,
          isActive: (item, p) => (item.href === "/" ? p === "/" : p === item.href || p.startsWith(`${item.href}/`)),
          logo: <FacingLogo>{(r) => <Logo rotate={r} />}</FacingLogo>,
          footer: (
            <Box className="flex items-center gap-2 px-1 text-xs text-foreground-muted">
              <Database className="h-3.5 w-3.5" />
              SQLite · local
            </Box>
          ),
        }}
        header={{
          // relative: the environment badge is centred on the whole header, whatever the widths of the sides.
          className: "relative",
          title: <Text isTruncated size="sm" weight="normal" isMuted className="hidden max-w-[32vw] font-sans sm:block">{s.user.email}</Text>,
          children: (
            <>
              {schema.env && (
                <Box className="pointer-events-none absolute left-1/2 -translate-x-1/2">
                  <Badge variant={schema.env === "production" ? "danger" : schema.env === "staging" ? "warning" : "primary"} ping>
                    {schema.env}
                  </Badge>
                </Box>
              )}
              <Button
                variant="ghost"
                size="sm"
                icon={<LogOut className="h-4 w-4" />}
                onClick={async () => {
                  await api.post("/auth/logout", { refreshToken: s.refreshToken }).catch(() => {});
                  session.set(null);
                  navigate("/");
                }}
              >
                Sign out
              </Button>
            </>
          ),
        }}
      >
        <Box className="mx-auto max-w-[1400px]">{page}</Box>
      </AdminShell>
      {/* Outside the shell: a backdrop-filter ancestor would turn "fixed" into "absolute". */}
      <MantaOverlay />
    </SchemaContext.Provider>
  );
}
