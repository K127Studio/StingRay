import { forwardRef, useSyncExternalStore, type AnchorHTMLAttributes, type MouseEvent } from "react";

export const BASE = "/admin";

const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  window.addEventListener("popstate", fn);
  return () => {
    listeners.delete(fn);
    window.removeEventListener("popstate", fn);
  };
};
const read = () => window.location.pathname.replace(new RegExp(`^${BASE}`), "") || "/";

export function navigate(to: string, replace = false) {
  const url = to.startsWith(BASE) ? to : `${BASE}${to.startsWith("/") ? to : `/${to}`}`;
  if (replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  listeners.forEach((fn) => fn());
}

/** Current path without the /admin base, e.g. "/content/posts". */
export const usePath = () => useSyncExternalStore(subscribe, read);

export function match(pattern: string, path: string): Record<string, string> | null {
  const p = pattern.split("/").filter(Boolean);
  const s = path.split("/").filter(Boolean);
  if (p.length !== s.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < p.length; i++) {
    if (p[i].startsWith(":")) params[p[i].slice(1)] = decodeURIComponent(s[i]);
    else if (p[i] !== s[i]) return null;
  }
  return params;
}

/** The `Link` Dem UI renders: client-side navigation inside the admin. */
export const RouterLink = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement>>(function RouterLink({ href = "/", onClick, ...props }, ref) {
  const full = href.startsWith("http") || href.startsWith(BASE) ? href : `${BASE}${href}`;
  return (
    <a
      ref={ref}
      href={full}
      onClick={(e: MouseEvent<HTMLAnchorElement>) => {
        onClick?.(e);
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || href.startsWith("http") || props.target) return;
        e.preventDefault();
        navigate(href);
      }}
      {...props}
    />
  );
});
