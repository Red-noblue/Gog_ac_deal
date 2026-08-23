export function charLen(s: string): number {
  return Array.from(s).length;
}

export function truncateText(s: string, maxChars: number): { text: string; truncated: boolean } {
  const chars = Array.from(s);
  if (chars.length <= maxChars) return { text: s, truncated: false };
  return { text: chars.slice(0, Math.max(0, maxChars - 1)).join("") + "…", truncated: true };
}

