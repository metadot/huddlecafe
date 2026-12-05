import type { Metadata } from "next";
import { ProbeFrame } from "@/components/admin/connection-probe-frame";

export const metadata: Metadata = { title: "Connection test", robots: { index: false, follow: false } };

/**
 * The connection test's probe page, loaded by /admin#calls in a hidden same-origin iframe. Outside (main), so
 * no call, chat or presence provider runs here: the probes patch only this document's RTCPeerConnection, and
 * removing the iframe ends everything they created (docs/proposals/connection-test.md). It holds no data and
 * does nothing until its parent sends tokens.
 */
export default function ConnectionTestProbePage() {
  return <ProbeFrame />;
}
