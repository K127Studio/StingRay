import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { UIProvider } from "@dem-ui/core";
import theme from "../theme";
import { apiUrl } from "./api";
import { backgroundFromClasses } from "./colors";

/** Settings → Appearance, applied as Dem UI token overrides on top of the Stingray theme. */

export type FontSource = "bundled" | "system" | "google";
export interface FontChoice {
  family: string;
  source: FontSource;
}
export const COLOR_KEYS = ["accent", "primary", "background", "surface", "surfaceMuted", "foreground", "foregroundMuted", "border", "danger", "success", "warning"] as const;
export type ColorKey = (typeof COLOR_KEYS)[number];
export interface Appearance {
  primaryFont: FontChoice;
  secondaryFont: FontChoice;
  colors: Partial<Record<ColorKey, string>>;
  /** Each glow colour's opacity is its hex alpha, as the colour picker sets it. */
  glow: { enabled: boolean; colors: [string, string, string] };
  radius: "default" | "sharp" | "rounded";
  /** Page background as GranularBgColorPicker classes (dark mode); "" = theme. */
  background: string;
  /** The corner manta swims and glows while the admin saves or loads (the logo turns on hover regardless). */
  animateStingray: boolean;
}

/** Dark Glass values, shown as placeholders and used for "reset". */
export const GLASS_COLORS: Record<ColorKey, string> = {
  accent: "#8b8cf8",
  primary: "#f4f4f5",
  background: "#0a0a0a",
  surface: "#141416",
  surfaceMuted: "#1f1f23",
  foreground: "#f4f4f5",
  foregroundMuted: "#a1a1aa",
  border: "#ffffff1a",
  danger: "#f87171",
  success: "#4ade80",
  warning: "#fbbf24",
};
export const DEFAULT_APPEARANCE: Appearance = {
  primaryFont: { family: "Inter Variable", source: "bundled" },
  secondaryFont: { family: "Inter Variable", source: "bundled" },
  colors: {},
  glow: { enabled: true, colors: ["#6366f133", "#ec48991a", "#0ea5e91a"] },
  radius: "default",
  background: "",
  animateStingray: true,
};

const TOKEN: Record<ColorKey, string> = {
  accent: "accent",
  primary: "primary",
  background: "background",
  surface: "surface",
  surfaceMuted: "surface-muted",
  foreground: "foreground",
  foregroundMuted: "foreground-muted",
  border: "border",
  danger: "danger",
  success: "success",
  warning: "warning",
};

function rgb(hex: string) {
  const h = hex.replace("#", "");
  const full = (h.length === 3 ? [...h].map((c) => c + c).join("") : h).slice(0, 6);
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
}
const luminance = (hex: string) => {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
/** Text color that reads on a filled background (buttons, badges). */
export const onColor = (hex: string) => (luminance(hex) > 0.4 ? "#0a0a0a" : "#fafafa");
/** Opacity carried by a hex (#rrggbbaa), 1 when it has none. */
export const hexAlpha = (hex: string) => {
  const h = hex.replace("#", "");
  return h.length === 8 ? parseInt(h.slice(6), 16) / 255 : h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
};
const alpha = (hex: string, a: number) => `rgb(${rgb(hex).join(" ")} / ${Math.max(0, Math.min(1, a)).toFixed(3)})`;

const stack = (f: FontChoice) => (f.source === "system" ? "system-ui, -apple-system, Segoe UI, sans-serif" : `"${f.family}", ui-sans-serif, sans-serif`);

export function tokensFor(a: Appearance): Record<string, string> {
  const t: Record<string, string> = {
    "font-body": stack(a.primaryFont),
    "font-interactive": stack(a.primaryFont),
    "font-display": stack(a.secondaryFont),
  };
  for (const k of COLOR_KEYS) {
    const v = a.colors[k];
    if (!v) continue;
    if (k === "border") {
      // The picker's opacity is the border's; the strong border is a bit over twice as opaque.
      const o = hexAlpha(v);
      t.border = alpha(v, o);
      t["border-strong"] = alpha(v, Math.min(1, o * 2.2));
      continue;
    }
    t[TOKEN[k]] = v;
    if (["accent", "primary", "danger", "success", "warning"].includes(k)) t[`on-${TOKEN[k]}`] = onColor(v);
    if (k === "accent") t.focus = v;
  }
  // Each glow colour carries its own opacity, straight from the colour picker.
  const [c1, c2, c3] = a.glow.colors.map((c) => alpha(c, hexAlpha(c)));
  const glow = a.glow.enabled
    ? `radial-gradient(50rem 30rem at 15% -5%, ${c1}, transparent 70%), radial-gradient(40rem 26rem at 90% 5%, ${c2}, transparent 70%), radial-gradient(50rem 30rem at 50% 110%, ${c3}, transparent 70%)`
    : "";
  // Page background from the background picker: a solid colour, or a gradient under the glow.
  const bg = backgroundFromClasses(a.background ?? "");
  if (bg && !bg.image) t.background = bg.color;
  t["page-image"] = [glow, bg?.image].filter(Boolean).join(", ") || "none";
  if (a.radius === "sharp") Object.assign(t, { "radius-control": "0.25rem", "radius-card": "0.375rem", "radius-modal": "0.5rem" });
  if (a.radius === "rounded") Object.assign(t, { "radius-control": "0.75rem", "radius-card": "1.25rem", "radius-modal": "1.5rem" });
  return t;
}

/** Loads Google fonts with a stylesheet link (only those marked "google"). */
function useGoogleFonts(fonts: FontChoice[]) {
  const families = [...new Set(fonts.filter((f) => f.source === "google" && f.family).map((f) => f.family))];
  const href = families.length ? `https://fonts.googleapis.com/css2?${families.map((f) => `family=${encodeURIComponent(f).replace(/%20/g, "+")}:wght@400;500;600;700`).join("&")}&display=swap` : "";
  useEffect(() => {
    if (!href) return;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.dataset.stingrayFonts = "";
    document.head.appendChild(link);
    return () => link.remove();
  }, [href]);
}

interface Ctx {
  saved: Appearance;
  /** What the admin shows now: unsaved edits, else the saved settings. */
  active: Appearance;
  /** Unsaved edits shown live; null when none. */
  setPreview: (a: Appearance | null) => void;
  reload: () => Promise<void>;
}
const AppearanceContext = createContext<Ctx>({ saved: DEFAULT_APPEARANCE, active: DEFAULT_APPEARANCE, setPreview: () => {}, reload: async () => {} });
export const useAppearance = () => useContext(AppearanceContext);

export function AppearanceProvider({ children, labels, Link }: { children: ReactNode; labels: any; Link: any }) {
  const [saved, setSaved] = useState<Appearance>(DEFAULT_APPEARANCE);
  const [preview, setPreview] = useState<Appearance | null>(null);
  const reload = async () => {
    try {
      const res = await fetch(apiUrl("/auth/appearance"));
      if (res.ok) setSaved({ ...DEFAULT_APPEARANCE, ...(await res.json()) });
    } catch {
      // Defaults are fine when the API is unreachable.
    }
  };
  useEffect(() => {
    void reload();
  }, []);
  const active = preview ?? saved;
  useGoogleFonts([active.primaryFont, active.secondaryFont]);
  const overrides = useMemo(() => ({ tokens: tokensFor(active) as any }), [active]);
  return (
    <AppearanceContext.Provider value={{ saved, active, setPreview, reload }}>
      <UIProvider theme={theme} mode="dark" isPage Link={Link} labels={labels} overrides={overrides}>
        {children}
      </UIProvider>
    </AppearanceContext.Provider>
  );
}
