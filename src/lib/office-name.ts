/** Sanitizes a name by removing invalid characters and normalizing whitespace */
export function sanitizeOfficeName(value: string): string {
  return (
    value
      .trim()
      // Remove characters that aren't letters, numbers, emojis, or allowed punctuation
      .replace(/[^\p{L}\p{N}\p{Emoji}\s\-_&'.,!]/gu, "")
      // Collapse multiple spaces into single space
      .replace(/\s+/g, " ")
      .trim()
  );
}
