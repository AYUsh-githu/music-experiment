/**
 * GET /api/stream — Resolve a public 30-second iTunes preview fallback URL.
 *
 * Full-track playback runs client-side through the official YouTube IFrame
 * Player API. When a track cannot play via the IFrame player, the client calls
 * this route to obtain a proxied same-origin 30-second iTunes preview
 * (`isPreview: true`).
 */
import { NextRequest, NextResponse } from "next/server";
import {
  clampNumericParam,
  parseOptionalTextParam,
  parseVideoIdParam,
} from "@/lib/server/apiGuard";
import { resolveStream, sources } from "@/lib/server/sources/resolver";
import { cleanArtist, cleanTitle } from "@/lib/server/text";
import type { ServiceError } from "@/lib/server/sources/types";
import type { ApiError, StreamResponse, Track, TrackId } from "@/lib/types";

const MAX_DURATION_SEC = 21_600;
export const maxDuration = 30;

export async function GET(request: NextRequest): Promise<NextResponse<StreamResponse>> {
  const sp = request.nextUrl.searchParams;
  const vidCheck = parseVideoIdParam(sp.get("videoId"), { required: false });
  if (!vidCheck.ok) {
    return NextResponse.json(vidCheck.error, { status: 400 });
  }
  const titleCheck = parseOptionalTextParam(sp.get("title"), "title");
  if (!titleCheck.ok) {
    return NextResponse.json(titleCheck.error, { status: 400 });
  }
  const artistCheck = parseOptionalTextParam(sp.get("artist"), "artist");
  if (!artistCheck.ok) {
    return NextResponse.json(artistCheck.error, { status: 400 });
  }

  const videoId = vidCheck.value;
  let title = titleCheck.value;
  let artist = artistCheck.value;
  if (!videoId && !title) {
    const err: ApiError = {
      ok: false,
      code: "BAD_REQUEST",
      message: "Missing videoId or title",
    };
    return NextResponse.json(err, { status: 400 });
  }
  let duration = clampNumericParam(sp.get("duration"), 0, 0, MAX_DURATION_SEC);
  const q = sp.get("quality");
  const quality: "best" | "low" = q === "low" ? "low" : "best";

  if (videoId && (!title || !artist)) {
    const info = await sources.youtube.getTrackInfo(videoId);
    if (!title) title = cleanTitle(info.title);
    if (!artist) artist = cleanArtist(info.artist);
    if (duration === 0 && info.duration > 0) {
      duration = Math.min(MAX_DURATION_SEC, Math.round(info.duration));
    }
  }

  const track: Track = {
    id: `yt:${videoId}` as TrackId,
    source: "youtube",
    videoId,
    title,
    artist,
    duration,
    artwork: "",
  };

  try {
    const resolved = await resolveStream(track, { quality });
    const playable: Track = { ...track, streamUrl: resolved.url, isPreview: true };
    return NextResponse.json({
      ok: true,
      track: playable,
      servedBy: resolved.source,
      resolveMs: resolved.resolveMs ?? 0,
    } satisfies StreamResponse);
  } catch (err) {
    const e = err as Partial<ServiceError>;
    const safeTitle = title.replace(/[\r\n\u0000-\u001f\u007f]+/g, "").slice(0, 80);
    console.warn(`[api/stream] preview failed for "${safeTitle}" code=${e?.code ?? "NO_SOURCE"}`);
    const apiErr: ApiError = {
      ok: false,
      code: e?.code ?? "NO_SOURCE",
      message: e?.message ?? "No 30-second preview available",
      ...(Array.isArray(e?.attempts) ? { attempts: e.attempts } : {}),
    };
    return NextResponse.json(apiErr, { status: 503 });
  }
}
