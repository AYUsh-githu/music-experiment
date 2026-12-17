/**
 * GET /api/search — Search endpoint (plan §3.1 / Phase 1).
 *
 * WHY this is a thin route: all search/enrichment/failover logic lives in the
 * resolver (src/lib/server/sources/resolver.ts), which is the single choreography
 * point. This handler only parses the query, enforces limits, and maps results
 * to the canonical JSON contract (SearchResponse) — keeping the HTTP layer dumb
 * and swappable.
 */
import { NextRequest, NextResponse } from "next/server";
import {
  clampNumericParam,
  parseRequiredTextParam,
} from "@/lib/server/apiGuard";
import { cachedQuery, writeQueryCache } from "@/lib/server/queryCache";
import { SEARCH_FILTER_VERSION } from "@/lib/server/searchFilter";
import { getSearchEnrichBudgetMs, searchTracks } from "@/lib/server/sources/resolver";
import type { ApiError, SearchResponse, Track } from "@/lib/types";

/** Clamped search-result count. Plan asks for a sane limit so one huge query
 *  never bloats the payload or the iTunes enrichment fan-out. */
const DEFAULT_LIMIT = 12;
const MIN_LIMIT = 1;
const MAX_LIMIT = 50;

const SEARCH_TTL_MS = 10 * 60 * 1000;
const SEARCH_STALE_MS = 20 * 60 * 1000;

function normalizeSearchKey(raw: string): string {
  return raw.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Handles `GET /api/search?q=<query>&limit=<n>`.
 *
 * - `q` is required; missing → 400 BAD_REQUEST.
 * - `limit` optional; clamped into [1,50], default 12.
 * - Cached under `search:v<filterVersion>:<normalized>:<limit>` (10 min fresh, 20 min stale).
 * - Time-boxes iTunes artwork enrichment on misses; stragglers upgrade cache.
 * - Any resolver failure → 502 SEARCH_FAILED (typed ApiError envelope).
 */
export async function GET(request: NextRequest): Promise<NextResponse<SearchResponse>> {
  const qCheck = parseRequiredTextParam(request.nextUrl.searchParams.get("q"), "search query");
  if (!qCheck.ok) {
    return NextResponse.json(qCheck.error, { status: 400 });
  }
  const q = qCheck.value;

  const limit = clampNumericParam(
    request.nextUrl.searchParams.get("limit"),
    DEFAULT_LIMIT,
    MIN_LIMIT,
    MAX_LIMIT,
  );
  const cacheKey = `v${SEARCH_FILTER_VERSION}:${normalizeSearchKey(q)}:${limit}`;

  try {
    const { value: results, status } = await cachedQuery<Track[]>({
      namespace: "search",
      key: cacheKey,
      ttlMs: SEARCH_TTL_MS,
      staleMs: SEARCH_STALE_MS,
      isCacheable: (list) => Array.isArray(list) && list.length > 0,
      load: () =>
        searchTracks(q, limit, {
          enrichBudgetMs: getSearchEnrichBudgetMs(),
          onEnriched: (full) => {
            if (full.length > 0) {
              writeQueryCache({
                namespace: "search",
                key: cacheKey,
                value: full,
                ttlMs: SEARCH_TTL_MS,
                staleMs: SEARCH_STALE_MS,
              });
            }
          },
        }),
    });
    return NextResponse.json(
      { ok: true, results } satisfies SearchResponse,
      { headers: { "X-Cache": status } },
    );
  } catch (err) {
    // Log the underlying cause server-side; never leak raw stack traces to the
    // client. The client only needs a friendly, typed 502.
    console.error(`[api/search] failed for "${q}"`, err);
    const apiErr: ApiError = {
      ok: false,
      code: "SEARCH_FAILED",
      message: "Search unavailable",
      source: "youtube",
    };
    return NextResponse.json(apiErr, { status: 502 });
  }
}
