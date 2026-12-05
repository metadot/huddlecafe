"use client";

import { createContext, useContext, type ReactNode } from "react";
type Legal = { terms: string; privacy: string } | null;
const AuthMetadata = createContext<Legal>(null);
export function AuthMetadataProvider({ legal, children }: { legal: Legal; children: ReactNode }) {
  return <AuthMetadata value={legal}>{children}</AuthMetadata>;
}
export function AuthLegalLine() {
  const legal = useContext(AuthMetadata);
  if (!legal) return null;
  return <p className="text-base text-ink-2">By signing in, you agree to the <a className="text-accent-text underline visited:text-ink-2" href={legal.terms}>Terms</a> and acknowledge the <a className="text-accent-text underline visited:text-ink-2" href={legal.privacy}>Privacy policy</a>.</p>;
}
