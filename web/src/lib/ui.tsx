import { createContext, useCallback, useContext, useEffect, useRef, useState, type ElementType, type ReactNode } from "react";
import { Icon } from "@dem-ui/core";
import { Badge, Box, Button, Card, CardContent, CardHeader, Code, Input, Paragraph, Text, Textarea, type ButtonProps, type TextareaProps } from "@dem-ui/core/base";
import { ComingSoonPlaceholder } from "@dem-ui/core/ui";
import { Copy } from "lucide-react";
import { CODE_FIELD } from "../theme";

/* What Dem UI does not have, built from its components: toasts, a file button, a code editor field,
   a figure with a label. Everything else comes straight from the library. */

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
  const remove = (id: number) => setToasts((t) => t.filter((x) => x.id !== id));
  const push = useCallback((kind: Toast["kind"], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => remove(id), kind === "error" ? 7000 : 3500);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <Box className="pointer-events-none fixed right-4 bottom-4 z-[100] flex w-96 max-w-[calc(100vw-2rem)] flex-col gap-2">
        {toasts.map((t) => (
          <Card key={t.id} role="status" variant="glass" className="pointer-events-auto flex-row items-start gap-3 bg-surface/80 px-4 py-3 shadow-modal">
            <Icon name={t.kind === "ok" ? "checkCircle" : "alert"} className={`mt-0.5 h-4 w-4 shrink-0 ${t.kind === "ok" ? "text-success" : "text-danger"}`} />
            <Text size="sm" className="min-w-0 flex-1 break-words">
              {t.text}
            </Text>
            <Button variant="text" size="text" aria-label="Close" icon={<Icon name="close" className="h-4 w-4" />} onClick={() => remove(t.id)} />
          </Card>
        ))}
      </Box>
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
      <CardContent>{children}</CardContent>
    </Card>
  );
}

/**
 * Smooth open and close for a row that has more than one control, where Dem UI's Accordion (one
 * button as wide as the row) does not fit. Children mount on first open and stay mounted.
 */
export function Collapse({ open, children, className }: { open: boolean; children: ReactNode; className?: string }) {
  // The wrapper is always in the DOM at 0fr, so switching to 1fr transitions even when the content mounts in the same render.
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  return (
    <Box className={`grid transition-[grid-template-rows,opacity] duration-300 ease-out ${open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"}`}>
      <Box className="min-h-0 overflow-hidden" inert={!open}>
        {mounted && <Box className={className}>{children}</Box>}
      </Box>
    </Box>
  );
}

export function Stat({ label, value, hint, icon: StatIcon }: { label: string; value: ReactNode; hint?: ReactNode; icon?: ElementType<{ className?: string }> }) {
  return (
    <Card>
      <CardContent>
        <Text as="div" size="xs" isMuted isUppercase className="flex items-center justify-between tracking-wide">
          {label}
          {StatIcon && <StatIcon className="h-4 w-4" />}
        </Text>
        <Paragraph size="3xl" weight="semibold" className="mt-2 font-display tracking-tight tabular-nums">
          {value}
        </Paragraph>
        {hint && (
          <Paragraph size="xs" isMuted className="mt-1">
            {hint}
          </Paragraph>
        )}
      </CardContent>
    </Card>
  );
}

export function Empty({ icon, title, children }: { icon?: ElementType<{ className?: string }>; title: ReactNode; children?: ReactNode }) {
  return <ComingSoonPlaceholder icon={icon} title={title} description={children} />;
}

export const Loading = ({ className }: { className?: string }) => (
  <Text as="div" role="status" isMuted className={className}>
    Loading…
  </Text>
);

/** A Textarea for JSON, SQL and queries: monospace, and Tab indents instead of leaving the field. */
export function CodeArea({ value, onChange, rows = 10, className = "", onKeyDown, ...props }: Omit<TextareaProps, "value" | "onChange"> & { value: string; onChange: (v: string) => void }) {
  return (
    <Textarea
      spellCheck={false}
      value={value}
      rows={rows}
      onKeyDown={(e: any) => {
        if (e.key === "Tab") {
          e.preventDefault();
          const t = e.currentTarget as HTMLTextAreaElement;
          const { selectionStart: s, selectionEnd: en } = t;
          onChange(`${value.slice(0, s)}  ${value.slice(en)}`);
          requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
        }
        onKeyDown?.(e);
      }}
      onChange={onChange}
      className={`${CODE_FIELD} ${className}`}
      {...props}
    />
  );
}

/** A CodeArea for a JSON value. Reports each change with `ok: false` while the text does not parse. */
export function JsonField({ value, onChange, ...props }: Omit<TextareaProps, "value" | "onChange"> & { value: unknown; onChange: (value: any, ok: boolean) => void }) {
  const [text, setText] = useState(() => (value === null || value === undefined ? "" : JSON.stringify(value, null, 2)));
  const [invalid, setInvalid] = useState(false);
  return (
    <CodeArea
      {...props}
      value={text}
      error={invalid ? "Invalid JSON" : undefined}
      onChange={(t) => {
        setText(t);
        try {
          onChange(t.trim() ? JSON.parse(t) : null, true);
          setInvalid(false);
        } catch {
          setInvalid(true);
          onChange(null, false);
        }
      }}
    />
  );
}

/** "Only if…": the conditions of automations, webhooks and apps. See core/conditions.ts. */
export const ConditionsField = ({ value, onChange }: { value: unknown; onChange: (value: any, ok: boolean) => void }) => (
  <JsonField
    label="Only if (optional filter on the record)"
    value={value}
    rows={3}
    placeholder={'{ "status": "published", "price": { "_gt": 100 }, "_changed": ["status"] }'}
    description={'Same operators as queries. "_changed": one of these fields changes. "_became": the record starts to match now, like { "_became": { "status": "ready" } }'}
    onChange={onChange}
  />
);

/** A value to copy: a key, a secret, a link. */
export function Copyable({ value, iconOnly }: { value: string; iconOnly?: boolean }) {
  const act = useAction();
  return (
    <Box className="flex items-center gap-2">
      <Code isBlock className="min-w-0 flex-1">
        {value}
      </Code>
      <Button size={iconOnly ? "icon" : "sm"} variant="secondary" aria-label="Copy" icon={<Copy className="h-4 w-4" />} onClick={() => act(() => navigator.clipboard.writeText(value), "Copied")}>
        {!iconOnly && "Copy"}
      </Button>
    </Box>
  );
}

/** A Button that opens the file picker. */
export function FileButton({ onPick, accept, multiple, ...props }: Omit<ButtonProps, "onClick"> & { onPick: (files: File[]) => void; accept?: string; multiple?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Button {...props} onClick={() => input.current?.click()} />
      <Input
        ref={input}
        type="file"
        accept={accept}
        multiple={multiple}
        aria-hidden
        tabIndex={-1}
        classNames={{ root: "hidden" }}
        onChange={() => {
          const files = [...(input.current?.files ?? [])];
          // Emptied, so choosing the same file again still counts as a change.
          if (input.current) input.current.value = "";
          if (files.length) onPick(files);
        }}
      />
    </>
  );
}

export const StatusBadge = ({ status }: { status: string }) => <Badge variant={status === "success" ? "success" : status === "failed" ? "danger" : status === "retrying" ? "warning" : "neutral"}>{status}</Badge>;

export const fmtDate = (s?: string | null) => (s ? new Date(s).toLocaleString("en-GB", { dateStyle: "short", timeStyle: "medium" }) : "—");

export function preview(v: unknown, max = 60): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "boolean") return v ? "true" : "false";
  const s = typeof v === "object" ? JSON.stringify(v) : String(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
