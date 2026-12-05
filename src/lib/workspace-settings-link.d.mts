export type SettingsLinkConfig = { label: string; template: string; secret: string | null; origin: string };
export class SettingsLinkConfigError extends Error { code: string; }
export function readSettingsLinkConfig(env?: Record<string, string | undefined>): SettingsLinkConfig | null;
export function workspaceSettingsUrl(config: SettingsLinkConfig, owner: { workspaceId: string; email: string }, now?: number, nonce?: Uint8Array): string;
