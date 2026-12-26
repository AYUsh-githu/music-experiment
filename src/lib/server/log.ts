/**
 * Safe log-text sanitization shared across server modules.
 *
 * Replaces http(s) URLs with `<url>`, strips control characters, collapses
 * whitespace, and caps length so untrusted upstream strings cannot spoof log
 * lines or leak raw stream URLs.
 */
export function sanitizeLogText(raw: string, maxLen = 200): string {
  return raw
    .replace(/https?:\/\/\S+/gi, "<url>")
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}
