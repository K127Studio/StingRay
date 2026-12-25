import { createContext, useContext, type ReactNode } from "react";

/** The sections of the panel a role may view ("read") or change ("write"). Same list as the server. */
export const SECTIONS = ["content", "media", "schema", "apiKeys", "webhooks", "automations", "apps", "users", "settings", "backups"] as const;
export type Section = (typeof SECTIONS)[number];
export type Level = "none" | "read" | "write" | "custom";
export type PanelLevels = Record<Section, Level>;

const AccessContext = createContext<PanelLevels | null>(null);
export const AccessProvider = AccessContext.Provider;

export function useAccess() {
  const levels = useContext(AccessContext);
  const level = (s: Section): Level => levels?.[s] ?? "none";
  return {
    level,
    canView: (s: Section) => level(s) !== "none",
    /** "custom" content is decided per model (model.access). */
    canEdit: (s: Section) => level(s) === "write",
  };
}

/** Its children only for those who may change the section. The server checks again. */
export function Editable({ section, children }: { section: Section; children: ReactNode }) {
  return useAccess().canEdit(section) ? <>{children}</> : null;
}
