/** The Settings sections in rail order; the first one is what `/settings` opens. */
export const SETTINGS_SECTIONS = [
  { id: "general", label: "General" },
  { id: "bandwidth", label: "Bandwidth" },
  { id: "notifications", label: "Notifications" },
  { id: "mcp", label: "MCP & mirror" },
  { id: "account", label: "Account" },
  { id: "server", label: "Server" },
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]["id"];

export const DEFAULT_SECTION: SettingsSection = SETTINGS_SECTIONS[0].id;

/** `?section=` as typed in the URL; the default and anything unknown stay out of it. */
export function parseSection(value: unknown): SettingsSection | undefined {
  const id = SETTINGS_SECTIONS.find((s) => s.id === value)?.id;
  return id === DEFAULT_SECTION ? undefined : id;
}
