import { readAuthMetadata } from "@/lib/auth-metadata.mjs";
import { AuthMetadataProvider } from "@/components/auth-metadata";

/** Server-owned runtime settings cross into the client only as sanitized public values. */
export function AuthPageLayout({ children }: { children: React.ReactNode }) {
  const { legal } = readAuthMetadata();
  return <AuthMetadataProvider legal={legal}><div className="flex min-h-dvh flex-col bg-canvas">
    {children}
  </div></AuthMetadataProvider>;
}
