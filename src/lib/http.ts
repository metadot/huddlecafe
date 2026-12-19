/**
 * An HTTP body, or null once it passes `limit` bytes. Content-Length is
 * checked first when present, but HTTP/2 and proxies may omit it, so the
 * stream is counted too and abandoned as soon as it is too big. Route
 * handlers that read a body should use this rather than buffering it whole.
 */
export async function readCapped(message: Request | Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(message.headers.get("content-length")) > limit) return null;
  const reader = message.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.length; }
  return body;
}
