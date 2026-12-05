/**
 * Where this copy's source code lives, for the link in Your settings.
 *
 * Huddle Cafe is under the AGPL-3.0, whose section 13 asks anyone who runs a
 * modified copy over a network to offer its users that copy's source. Set
 * SOURCE_CODE_URL to where your modified source is published; unset, the link
 * points at the project's public repository. Read at run time, on the server.
 */
export const PUBLIC_SOURCE_CODE_URL = "https://github.com/metadot/huddlecafe";

export function sourceCodeUrl(): string {
  const configured = process.env.SOURCE_CODE_URL?.trim();
  if (!configured) return PUBLIC_SOURCE_CODE_URL;
  try {
    const url = new URL(configured);
    // The link is shown before sign-in, so an address that could carry a
    // credential is never used: user:token@ in the address, a query string
    // (?private_token=, a signed URL), or any fragment (#access_token=, a bare
    // token, a JWT). A source address needs none of them. The env check
    // refuses the same addresses.
    const web = url.protocol === "https:" || url.protocol === "http:";
    const credentialFree = !url.username && !url.password && !url.search && !url.hash;
    return web && credentialFree ? url.toString() : PUBLIC_SOURCE_CODE_URL;
  } catch {
    return PUBLIC_SOURCE_CODE_URL;
  }
}
