import { createRecipes, defineTheme } from "@dem-ui/core";
import glass from "@dem-ui/theme-glass";

/**
 * Stingray's look, as a Dem UI theme on top of Dark Glass. Whatever makes a component look like
 * Stingray belongs here, once, and pages use the component as it is: no class strings to repeat.
 */
const CODE = "text-[12.5px] leading-[1.55] [tab-size:2]";
const CODE_SURFACE = "border border-border bg-black/40 text-foreground/90 [scrollbar-width:thin] [scrollbar-color:rgb(255_255_255/0.12)_transparent]";

const recipes = createRecipes({
  button: {
    // Labels never wrap: a two-line "Export schema" breaks the row's alignment.
    slots: { root: "shrink-0 whitespace-nowrap" },
    variants: {
      variant: {
        /** An action written as text: "Reset", "Send a new code". */
        text: "text-foreground-muted shadow-none [font-weight:400] tracking-normal hover:text-foreground",
        /** One entry of a side list. `aria-current` marks the open one. */
        nav: "justify-start text-left text-foreground-muted shadow-none [font-weight:400] tracking-normal hover:bg-white/5 hover:text-foreground active:scale-100 aria-[current]:bg-white/10 aria-[current]:text-foreground",
        /** A card that is one big button. `aria-pressed` marks it chosen. */
        tile: "flex-col items-stretch justify-start gap-0 rounded-card border border-border bg-white/[0.03] text-left whitespace-normal text-foreground shadow-none [font-weight:400] tracking-normal hover:border-border-strong active:scale-100 aria-pressed:border-accent/60 aria-pressed:bg-accent/10",
        /** A toggle in a toolbar. `aria-pressed` marks it on. */
        tool: "rounded-md text-foreground-muted shadow-none hover:bg-white/5 hover:text-foreground aria-pressed:bg-accent/20 aria-pressed:text-foreground disabled:opacity-30",
        /** A rounded choice: presets, shortcuts. */
        chip: "border border-border text-foreground-muted shadow-none [font-weight:400] tracking-normal hover:border-border-strong hover:text-foreground",
      },
      size: {
        /** As high as a small field, to sit beside one. */
        "icon-sm": "h-(--ui-control-sm) min-h-0 w-(--ui-control-sm) p-0",
        tile: "min-h-0 p-4 text-sm",
        text: "min-h-0 p-0 text-xs",
        row: "min-h-0 w-full shrink px-2 py-1.5 text-sm",
        tool: "h-7 min-h-0 w-7 p-0",
        chip: "min-h-0 px-2 py-0.5 text-xs",
      },
    },
  },
  card: {
    // The core drops the padding above the content after a header; under a bordered one it is needed.
    slots: { content: "not-first:pt-5" },
    variants: {
      variant: {
        /** A block inside a panel or a dialog: a field, a revision, a run. */
        inset: "rounded-control border border-border bg-white/[0.02]",
      },
      interactive: { true: "text-left hover:border-border-strong" },
    },
  },
  // On a phone a long tab list scrolls sideways inside the page instead of widening it.
  tabs: { slots: { list: "max-w-full", trigger: "inline-flex items-center gap-1.5", content: "pt-5" } },
  // "relative" keeps the table's hidden labels inside its own scroll area.
  dataTable: { slots: { table: "relative", empty: "px-10 py-20 text-sm" } },
  form: {
    slots: { note: "rounded-control border px-3 py-2" },
    variants: {
      noteTone: {
        info: { note: "border-accent/40 bg-accent/10 text-foreground" },
        warning: { note: "border-warning/40 bg-warning/10 text-foreground" },
        danger: { note: "border-danger/40 bg-danger/10 text-danger" },
      },
    },
  },
  /** "wide" takes the page's width: a file next to its form, a long run log. */
  modal: { variants: { size: { wide: { panel: "sm:max-w-none" } } } },
  fieldset: { slots: { legend: "font-medium" } },
  comingSoon: {
    slots: { root: "min-h-0 gap-2 rounded-card px-6 py-14", icon: "stroke-[1.25]", title: "font-body text-base tracking-normal [font-weight:500]" },
  },
  code: {
    slots: { root: "text-[1em]" },
    variants: {
      isBlock: { true: { root: `${CODE} ${CODE_SURFACE} overflow-auto p-3` }, false: { root: "rounded-none bg-transparent p-0 font-[family-name:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace]" } },
      /** A value to read or copy: a key, a link. */
      variant: { field: "rounded-control border border-border bg-black/30 px-2.5 py-2" },
    },
  },
  progress: {
    slots: {
      root: "text-[11px] font-normal text-foreground-muted",
      value: "font-body text-[11px]",
      bar: "h-1.5 appearance-none overflow-hidden rounded-full border-0 bg-white/10 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-accent [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-accent [&::-webkit-progress-value]:shadow-[0_0_10px_rgb(139_140_248/0.7)]",
    },
  },
  link: { variants: { variant: { default: "text-accent" } } },
  listToolbar: { slots: { root: "md:flex-row md:items-center", end: "empty:hidden", search: "sm:w-72 md:max-w-72 [&_input]:min-h-(--ui-control-sm) [&_input]:py-1.5" } },
});

/** Classes that turn a `Textarea` into an editor for JSON, SQL and queries. */
export const CODE_FIELD = `font-mono ${CODE} ${CODE_SURFACE} block p-3 placeholder:text-foreground-muted/60`;

export default defineTheme({
  name: "stingray",
  extends: glass,
  recipes,
  defaults: {
    badge: { size: "sm" },
    link: { underline: "none" },
    list: { marker: "none", spacing: "none" },
  },
});
