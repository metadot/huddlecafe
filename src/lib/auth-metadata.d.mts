export type AuthMetadata = { legal: { terms: string; privacy: string } | null; contact: string | null; warnings: { code: string; variables: string[]; rule: string; docs: string }[] };
export function parseAuthMetadata(env: Record<string, string | undefined>): AuthMetadata;
export function readAuthMetadata(env?: Record<string, string | undefined>, warn?: (line: string) => void): AuthMetadata;
