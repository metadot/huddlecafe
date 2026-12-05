/**
 * The key one inbox is counted under: lower case, with a "+tag" dropped from
 * the local part, since most providers deliver victim+anything@ to victim@.
 * Only limits use it; mail goes to the address as it was typed.
 */
export function inboxKey(email: string): string {
  const lower = email.toLowerCase().trim();
  const at = lower.lastIndexOf("@");
  if (at <= 0) return lower;
  const local = lower.slice(0, at);
  const plus = local.indexOf("+");
  return `${plus > 0 ? local.slice(0, plus) : local}${lower.slice(at)}`;
}
