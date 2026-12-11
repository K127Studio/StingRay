import { getSetting, setSetting } from "./system.js";
import { HttpError } from "./types.js";

/**
 * Settings → Appearance: fonts and colors of the admin UI, stored in _sr_settings ("appearance").
 * Public (GET /auth/appearance) because the login page uses it too; it holds no secrets.
 * Empty values keep the Dem UI Dark Glass defaults. The admin maps them onto Dem UI tokens.
 */

export type FontSource = "bundled" | "system" | "google";
export interface FontChoice {
  family: string;
  source: FontSource;
}

export const COLOR_KEYS = ["accent", "primary", "background", "surface", "surfaceMuted", "foreground", "foregroundMuted", "border", "danger", "success", "warning"] as const;
export type ColorKey = (typeof COLOR_KEYS)[number];

export interface Appearance {
  /** Body text, buttons, inputs. */
  primaryFont: FontChoice;
  /** Headings and titles. */
  secondaryFont: FontChoice;
  colors: Partial<Record<ColorKey, string>>;
  /** The blurred light behind the page (three colors) or none. */
  glow: { enabled: boolean; colors: [string, string, string]; intensity: number };
  radius: "default" | "sharp" | "rounded";
  /** Page background from the Dem UI GranularBgColorPicker (dark mode classes: solid or gradient); "" = theme. */
  background: string;
}

export const DEFAULT_APPEARANCE: Appearance = {
  primaryFont: { family: "Inter Variable", source: "bundled" },
  secondaryFont: { family: "Inter Variable", source: "bundled" },
  colors: {},
  glow: { enabled: true, colors: ["#6366f1", "#ec4899", "#0ea5e9"], intensity: 1 },
  radius: "default",
  background: "",
};

/** #rgb, #rrggbb, or #rrggbbaa when the picker set an opacity. */
const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
/** Tailwind-style classes as the background picker writes them: dark:bg-…, dark:from-[#…]/80, dark:via-[40%]. */
const BG_CLASSES = /^[a-z0-9:\-\[\]#\/% ]{0,400}$/i;
const FAMILY = /^[A-Za-z0-9][A-Za-z0-9 \-]{0,59}$/;
const SOURCES: FontSource[] = ["bundled", "system", "google"];

export function loadAppearance(): Appearance {
  const s = getSetting<Partial<Appearance> | undefined>("appearance") ?? {};
  return {
    primaryFont: { ...DEFAULT_APPEARANCE.primaryFont, ...s.primaryFont },
    secondaryFont: { ...DEFAULT_APPEARANCE.secondaryFont, ...s.secondaryFont },
    colors: { ...s.colors },
    glow: { ...DEFAULT_APPEARANCE.glow, ...s.glow },
    radius: s.radius ?? DEFAULT_APPEARANCE.radius,
    background: s.background ?? "",
  };
}

function font(input: Partial<FontChoice> | undefined, label: string): FontChoice {
  const family = String(input?.family ?? "").trim();
  const source = (input?.source ?? "bundled") as FontSource;
  if (!SOURCES.includes(source)) throw new HttpError(400, `${label}: unknown font source`);
  if (source === "system") return { family: "system-ui", source };
  if (!FAMILY.test(family)) throw new HttpError(400, `${label}: font family must be letters, digits, spaces or dashes`);
  return { family, source };
}

export function saveAppearance(input: Partial<Appearance>) {
  const colors: Appearance["colors"] = {};
  for (const k of COLOR_KEYS) {
    const v = String(input.colors?.[k] ?? "").trim();
    if (!v) continue;
    if (!HEX.test(v)) throw new HttpError(400, `Color "${k}" must be a hex value like #8b8cf8`);
    colors[k] = v.toLowerCase();
  }
  const glowColors = (input.glow?.colors ?? DEFAULT_APPEARANCE.glow.colors).map((c, i) => {
    const v = String(c ?? "").trim();
    if (!HEX.test(v)) throw new HttpError(400, `Glow color ${i + 1} must be a hex value`);
    return v.toLowerCase();
  }) as Appearance["glow"]["colors"];
  if (glowColors.length !== 3) throw new HttpError(400, "Glow needs three colors");
  const next: Appearance = {
    primaryFont: font(input.primaryFont, "Primary font"),
    secondaryFont: font(input.secondaryFont, "Secondary font"),
    colors,
    glow: { enabled: input.glow?.enabled !== false, colors: glowColors, intensity: Math.min(Math.max(Number(input.glow?.intensity ?? 1) || 1, 0), 2) },
    radius: (["default", "sharp", "rounded"] as const).includes(input.radius as any) ? input.radius! : "default",
    background: (() => {
      const v = String(input.background ?? "").trim();
      if (!BG_CLASSES.test(v)) throw new HttpError(400, "Background: unexpected characters");
      return v;
    })(),
  };
  setSetting("appearance", next);
  return next;
}
