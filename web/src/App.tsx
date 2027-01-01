import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { AdminShell, FormNote, LoginForm } from "@dem-ui/core/ui";
import { Badge, Box, Button, Heading, Paragraph, Text } from "@dem-ui/core/base";
import { Blocks, Boxes, ClipboardCheck, Code2, Database, FileClock, Gauge, Image as ImageIcon, KeyRound, Lock, LogOut, Settings, ShieldCheck, Table2, Webhook, Workflow } from "lucide-react";
import { api, session, type ComponentDef, type ModelDef, type PaginationSettings, type Session } from "./lib/api";
import { AccessProvider, type PanelLevels, type Section } from "./lib/access";
import { Empty, Loading } from "./lib/ui";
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
  if (step) return <TwoFactorStep step={step} logo={<Logo />} onCancel={() => setStep(null)} onSession={(s) => session.set(s)} />;
  return (
    <LoginForm
      logo={<Logo />}
      title="Stingray"
      subtitle="Sign in to manage data, APIs and settings."
      onSubmit={async ({ email, password }) => {
        const res = await api.post<any>("/auth/login", { email, password });
        if (res.twoFactorRequired) return setStep(res);
        session.set(res);
      }}
    />
  );
}

function Blocked({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <Box as="main" className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 p-6 text-center">
      <Logo />
      <Heading level={1} size="xl" className="text-foreground">
        {title}
      </Heading>
      <Paragraph isMuted>{text}</Paragraph>
      <Box className="flex gap-2">{children}</Box>
    </Box>
  );
}

/** Address, page, and the section it belongs to (none = open to everyone in the panel). */
const routes: [string, (p: Record<string, string>) => ReactNode, Section?][] = [
  ["/", () => <Dashboard />],
  ["/schema", () => <SchemaPage />, "schema"],
  ["/schema/:model", (p) => <SchemaPage selected={p.model} />, "schema"],
  ["/content", () => <ContentIndex />, "content"],
  ["/content/:model", (p) => <ContentPage key={p.model} model={p.model} />, "content"],
  ["/access", () => <AccessPage />, "users"],
  ["/api-keys", () => <ApiKeysPage />, "apiKeys"],
  ["/webhooks", () => <WebhooksPage />, "webhooks"],
  ["/media", () => <MediaPage />, "media"],
  ["/automations", () => <AutomationsPage />, "automations"],
  ["/apps", () => <AppsPage />, "apps"],
  ["/apps/:id", (p) => <AppPage key={p.id} id={p.id} />, "apps"],
  ["/review", () => <ReviewPage />, "content"],
  ["/explorer", () => <ExplorerPage />],
  ["/migrations", () => <MigrationsPage />, "schema"],
  ["/settings", () => <SettingsPage />],
];

export function App() {
  const s = useSession();
  const path = usePath();
  const [schema, setSchema] = useState<{ models: ModelDef[]; components: ComponentDef[]; env?: string; database?: string; pagination?: PaginationInfo }>({ models: [], components: [] });
  const reload = async () => setSchema(await api.get("/system/models"));

  // What this person may open. Asked again with every new token, so a changed role shows within minutes.
  const [levels, setLevels] = useState<PanelLevels | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const enter = async () => {
    setFailed(null);
    try {
      const me = await api.get<{ panel: PanelLevels }>("/auth/me");
      setLevels(me.panel);
      if (Object.values(me.panel).some((l) => l !== "none")) await reload();
    } catch (e) {
      setFailed((e as Error).message);
    }
  };
  useEffect(() => {
    if (s) enter();
    else setLevels(null);
  }, [s?.accessToken]);
  const signOut = async () => {
    await api.post("/auth/logout", { refreshToken: s?.refreshToken }).catch(() => {});
    session.set(null);
    navigate("/");
  };

  // Invitation links work signed out.
  if (path === "/accept-invite") return <AcceptInvite />;
  if (!s) return <Login />;
  if (!levels)
    return failed ? (
      <Blocked title="Stingray does not answer" text={failed}>
        <Button onClick={enter}>Try again</Button>
        <Button variant="secondary" onClick={signOut}>
          Sign out
        </Button>
      </Blocked>
    ) : (
      <Loading />
    );
  if (Object.values(levels).every((l) => l === "none"))
    return (
      <Blocked title="No access" text={`${s.user.email} can sign in, but its role opens no section of the panel. Ask an administrator to change it.`}>
        <Button onClick={signOut}>Sign out</Button>
      </Blocked>
    );

  let page: ReactNode = null;
  let section: Section | undefined;
  for (const [pattern, render, needs] of routes) {
    const params = match(pattern, path);
    if (params) {
      section = needs;
      page =
        needs && levels[needs] === "none" ? (
          <Empty icon={Lock} title="No access">
            Your role does not open this section.
          </Empty>
        ) : (
          render(params)
        );
      break;
    }
  }
  if (!page) page = <Dashboard />;

  const items = ([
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
  ]).filter((i) => {
    const needs = routes.find(([pattern]) => pattern === i.href)?.[2];
    return !needs || levels[needs] !== "none";
  });

  return (
    <AccessProvider value={levels}>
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
              {schema.database === "postgres" ? "PostgreSQL" : "SQLite · local"}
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
                onClick={signOut}
              >
                Sign out
              </Button>
            </>
          ),
        }}
      >
        <Box className="mx-auto flex max-w-[1400px] flex-col gap-4">
          {section && levels[section] === "read" && <FormNote>View only: your role can look at this section, not change it.</FormNote>}
          {page}
        </Box>
      </AdminShell>
      {/* Outside the shell: a backdrop-filter ancestor would turn "fixed" into "absolute". */}
      <MantaOverlay />
    </SchemaContext.Provider>
    </AccessProvider>
  );
}
