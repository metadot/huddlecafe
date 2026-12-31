/** Read an authenticated upload with a ceiling even if Content-Length is absent. */
export async function boundedBody(request: Request, maxBytes: number) {
  const length = request.headers.get("content-length");
  if (!request.body || (length !== null && Number(length) > maxBytes)) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}
