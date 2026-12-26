/**
 * Next 16 Request Interception (`src/proxy.ts`) for `/api/*`.
 *
 * WHY centralized here:
 *  - Enforces Host / Origin / Sec-Fetch-Site validation on every API route
 *    without touching pages, icons, or web manifest routes (`matcher: "/api/:path*"`).
 *  - Handles CORS preflight (`OPTIONS` -> `204`) and Range-friendly CORS headers
 *    for split deployments (Vercel frontend -> Render Docker backend).
 *  - Applies per-route-class token-bucket rate limits (exempting `/api/proxy`
 *    and shallow `/api/health`) on `globalThis`.
 *  - Attaches `X-Content-Type-Options: nosniff` and `Cross-Origin-Resource-Policy`
 *    on every `/api/*` response.
 */
import { NextResponse, type NextRequest } from "next/server";
import {
  API_SECURITY_HEADERS,
  CORS_ALLOW_HEADERS,
  CORS_ALLOW_METHODS,
  CORS_EXPOSE_HEADERS,
  applyApiSecurityHeaders,
  applyCorsHeaders,
  classifyApiRateBucket,
  consumeRateLimit,
  evaluateApiRequest,
  extractClientIpKey,
  isAllowedAuthority,
  isAllowedCorsOrigin,
  loadApiGuardConfig,
} from "@/lib/server/apiGuard";
import type { ApiError } from "@/lib/types";

export const config = {
  matcher: "/api/:path*",
};

export function proxy(request: NextRequest): NextResponse {
  const guardConfig = loadApiGuardConfig();
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  const pathname = request.nextUrl.pathname;

  if (request.method === "OPTIONS") {
    if (!isAllowedAuthority(host, guardConfig) || (origin !== null && !isAllowedCorsOrigin(origin, guardConfig))) {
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
    const headers = new Headers();
    applyApiSecurityHeaders(headers);
    headers.set("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
    headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
    headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
    headers.set("Access-Control-Max-Age", "86400");
    headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    headers.set("Vary", "Origin");
    applyCorsHeaders(headers, origin, guardConfig, pathname);
    return new NextResponse(null, { status: 204, headers });
  }

  const originDecision = evaluateApiRequest(
    {
      method: request.method,
      path: pathname,
      host,
      origin,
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
    pathname,
    request.nextUrl.searchParams,
  );
  const rateDecision = consumeRateLimit(bucketKey, {
    clientKey: extractClientIpKey(request.headers),
  });
  if (rateDecision.limited) {
    const err: ApiError = {
      ok: false,
      code: "RATE_LIMITED",
      message: "Too many requests — slow down a little",
    };
    const headers = new Headers({
      ...API_SECURITY_HEADERS,
      "Retry-After": String(rateDecision.retryAfterSec),
    });
    applyCorsHeaders(headers, origin, guardConfig, pathname);
    return NextResponse.json(err, { status: 429, headers });
  }

  const response = NextResponse.next();
  applyApiSecurityHeaders(response.headers);
  applyCorsHeaders(response.headers, origin, guardConfig, pathname);
  return response;
}
