import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { Badge, Card, CardContent, CardHeader } from "@dem-ui/core/base";
import { CheckCircle2, AlertTriangle, X } from "lucide-react";

/* ---------- data loading */

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | undefined>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const reload = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setData(await fnRef.current());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, loading, reload, setData };
}

/* ---------- toasts */

interface Toast {
  id: number;
  kind: "ok" | "error";
  text: string;
}
const ToastCtx = createContext<(kind: Toast["kind"], text: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const push = useCallback((kind: Toast["kind"], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="pointer-events-none fixed right-4 bottom-4 z-[100] flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className="pointer-events-auto flex items-start gap-3 rounded-card border border-border bg-surface/80 px-4 py-3 text-sm text-foreground shadow-modal backdrop-blur-xl"
          >
            {t.kind === "ok" ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" /> : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />}
            <span className="min-w-0 flex-1 break-words">{t.text}</span>
            <button className="text-foreground-muted hover:text-foreground" onClick={() => setToasts((x) => x.filter((y) => y.id !== t.id))} aria-label="Close">
              <X className="h-4 w-4" />
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

/** Runs an action, toasting its outcome. Returns the result or undefined on error. */
export function useAction() {
  const toast = useToast();
  return useCallback(
    async <T,>(fn: () => Promise<T>, success?: string): Promise<T | undefined> => {
      try {
        const r = await fn();
        if (success) toast("ok", success);
        return r;
      } catch (e) {
        toast("error", (e as Error).message);
        return undefined;
      }
    },
    [toast],
  );
}

/* ---------- layout bits */

export function Panel({ title, subtitle, actions, children, className }: { title?: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Card className={className}>
      {(title || actions) && <CardHeader title={title} subtitle={subtitle} actions={actions} hasBorder />}
      {/* Dem UI drops the content's top padding after a header (not-first:pt-0); with a bordered header that glues the body to the border. */}
      <CardContent className={title || actions ? "not-first:pt-5" : undefined}>{children}</CardContent>
    </Card>
  );
}

/**
 * Smooth open/close via grid-template-rows 0fr → 1fr (same technique as Dem UI's Accordion).
 * Children mount on first open and stay mounted, so edits survive closing.
 */
export function Collapse({ open, children, className = "" }: { open: boolean; children: ReactNode; className?: string }) {
  // The wrapper is always in the DOM at 0fr, so switching to 1fr transitions even when the content mounts in the same render.
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return (
    <div className={`grid transition-[grid-template-rows,opacity] duration-300 ease-out ${open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"}`}>
      <div className="min-h-0 overflow-hidden" inert={!open}>
        {mounted && <div className={className}>{children}</div>}
      </div>
    </div>
  );
}

export function Stat({ label, value, hint, icon: Icon }: { label: string; value: ReactNode; hint?: ReactNode; icon?: any }) {
  return (
    <Card>
      <CardContent>
        <div className="flex items-center justify-between text-xs tracking-wide text-foreground-muted uppercase">
          {label}
          {Icon && <Icon className="h-4 w-4" />}
        </div>
        <div className="mt-2 font-display text-3xl font-semibold tracking-tight text-foreground tabular-nums">{value}</div>
        {hint && <div className="mt-1 text-xs text-foreground-muted">{hint}</div>}
      </CardContent>
    </Card>
  );
}

export function Empty({ icon: Icon, title, children }: { icon?: any; title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-card border border-dashed border-border px-6 py-14 text-center">
      {Icon && <Icon className="h-8 w-8 text-foreground-muted" strokeWidth={1.25} />}
      <div className="font-medium text-foreground">{title}</div>
      {children && <div className="max-w-md text-sm text-foreground-muted">{children}</div>}
    </div>
  );
}

export function Code({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <pre className={`sr-code sr-scroll overflow-auto rounded-control border border-border bg-black/40 p-3 text-foreground/90 ${className}`}>{children}</pre>;
}

/** A monospace textarea for JSON and queries. */
export function CodeArea({ value, onChange, rows = 10, placeholder, className = "", onKeyDown }: { value: string; onChange: (v: string) => void; rows?: number; placeholder?: string; className?: string; onKeyDown?: (e: React.KeyboardEvent) => void }) {
  return (
    <textarea
      spellCheck={false}
      value={value}
      rows={rows}
      placeholder={placeholder}
      onKeyDown={(e) => {
        if (e.key === "Tab") {
          e.preventDefault();
          const t = e.currentTarget;
          const { selectionStart: s, selectionEnd: en } = t;
          onChange(`${value.slice(0, s)}  ${value.slice(en)}`);
          requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
        }
        onKeyDown?.(e);
      }}
      onChange={(e) => onChange(e.target.value)}
      className={`sr-code sr-scroll w-full resize-y rounded-control border border-border bg-black/40 p-3 text-foreground/90 outline-none placeholder:text-foreground-muted/60 focus:border-accent focus:ring-2 focus:ring-accent/25 ${className}`}
    />
  );
}

export const StatusBadge = ({ status }: { status: string }) => {
  const variant = status === "success" ? "success" : status === "failed" ? "danger" : status === "retrying" ? "warning" : "neutral";
  return (
    <Badge variant={variant} size="sm">
      {status}
    </Badge>
  );
};

export const fmtDate = (s?: string | null) => (s ? new Date(s).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "medium" }) : "—");

export function preview(v: unknown, max = 60): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "boolean") return v ? "true" : "false";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
