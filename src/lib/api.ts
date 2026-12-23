/**
 * Resolves backend API URLs for split deployments (Vercel frontend + Render
 * backend via `NEXT_PUBLIC_API_BASE`).
 *
 * When `NEXT_PUBLIC_API_BASE` is empty (local `npm run dev` or single-origin
 * hosting), relative `/api/...` paths are returned unchanged.
 */

export function getApiBase(): string {
  return (process.env.NEXT_PUBLIC_API_BASE || "").trim().replace(/\/+$/, "");
}

export function getApiUrl(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return path;
  // Leave already-absolute URLs untouched (external CDNs or pre-resolved URLs).
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const base = getApiBase();
  if (!base) return trimmed;
  return `${base}${trimmed.startsWith("/") ? trimmed : `/${trimmed}`}`;
}
