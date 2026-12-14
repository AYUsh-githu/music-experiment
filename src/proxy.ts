/**
 * Next 16 Request Interception (`src/proxy.ts`) for `/api/*`.
 *
 * WHY centralized here:
 *  - Enforces Host / Origin / Sec-Fetch-Site validation on every API route
 *    without touching pages, icons, or web manifest routes (`matcher: "/api/:path*"`).
 *  - Applies per-route-class token-bucket rate limits (exempting `/api/proxy`
 *    and shallow `/api/health`) on `globalThis`.
 *  - Attaches `X-Content-Type-Options: nosniff` and
 *    `Cross-Origin-Resource-Policy: same-origin` on every `/api/*` response.
 */
import { NextResponse, type NextRequest } from "next/server";
import {
  API_SECURITY_HEADERS,
  applyApiSecurityHeaders,
  classifyApiRateBucket,
  consumeRateLimit,
  evaluateApiRequest,
  loadApiGuardConfig,
} from "@/lib/server/apiGuard";
import type { ApiError } from "@/lib/types";

export const config = {
  matcher: "/api/:path*",
};

export function proxy(request: NextRequest): NextResponse {
  const guardConfig = loadApiGuardConfig();
  const originDecision = evaluateApiRequest(
    {
      method: request.method,
      path: request.nextUrl.pathname,
      host: request.headers.get("host"),
      origin: request.headers.get("origin"),
      secFetchSite: request.headers.get("sec-fetch-site"),
    },
    guardConfig,
  );

  if (!originDecision.allow) {
    const err: ApiError = {
      ok: false,
      code: "FORBIDDEN_ORIGIN",
      message: "Forbidden origin",
    };
    return NextResponse.json(err, {
      status: 403,
      headers: { ...API_SECURITY_HEADERS },
    });
  }

  const bucketKey = classifyApiRateBucket(
    request.nextUrl.pathname,
    request.nextUrl.searchParams,
  );
  const rateDecision = consumeRateLimit(bucketKey);
  if (rateDecision.limited) {
    const err: ApiError = {
      ok: false,
      code: "RATE_LIMITED",
      message: "Too many requests — slow down a little",
    };
    return NextResponse.json(err, {
      status: 429,
      headers: {
        ...API_SECURITY_HEADERS,
        "Retry-After": String(rateDecision.retryAfterSec),
      },
    });
  }

  const response = NextResponse.next();
  applyApiSecurityHeaders(response.headers);
  return response;
}
