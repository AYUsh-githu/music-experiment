"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  PanelCard,
  SettingsRow,
  SettingsSection,
} from "@/components/settings/SettingsBlocks";
import { cn } from "@/components/track/cn";
import { Check, Clock, TrendingUp, X } from "@/components/ui/icons";
import { useCanHover } from "@/hooks/useCanHover";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import type {
  HealthResponse,
  HealthSourceEntry,
  StreamSourceId,
} from "@/lib/types";
import { getApiUrl } from "@/lib/api";
import { useActivePlaybackEngine } from "@/lib/client/playState";
import {
  getYouTubeApiStatus,
  subscribeYouTubeApiStatus,
  type YouTubeApiStatus,
} from "@/lib/client/youtubeIframe";

type HealthOk = Extract<HealthResponse, { ok: true }>;

const SOURCE_ORDER: readonly {
  id: StreamSourceId;
  name: string;
  role: string;
}[] = [
  { id: "itunes", name: "iTunes", role: "30-second public preview fallback" },
];

const SOURCE_NAMES: Record<StreamSourceId, string> = {
  itunes: "iTunes preview",
};

/** Maps a server failure `kind` code into a plain-language sentence for Settings. */
function describeFailureKind(kind?: string): string | null {
  if (!kind) return null;
  switch (kind) {
    case "timeout":
      return "The source timed out before returning a preview";
    case "network":
    case "NETWORK_FAILURE":
      return "Network connection to the source failed";
    case "NO_PREVIEW":
      return "No matching 30-second preview was available";
    default:
      return "The source returned an unexpected error";
  }
}

type DerivedStatus = "Working" | "Not working" | "Unknown";

function deriveStatus(entry: HealthSourceEntry | undefined): DerivedStatus {
  if (!entry) return "Unknown";
  if (entry.probe) {
    return entry.probe.status === "up" ? "Working" : "Not working";
  }
  if (entry.okCount === 0 && entry.failCount === 0) {
    return "Unknown";
  }
  if (entry.lastOkAt && (!entry.lastFailureAt || entry.lastOkAt >= entry.lastFailureAt)) {
    return "Working";
  }
  if (entry.failCount > 0) {
    return "Not working";
  }
  return "Unknown";
}

function formatLastServed(
  lastServed: HealthOk["recent"]["lastServed"],
  nowMs: number,
): string {
  if (!lastServed) return "No fallback preview served yet in this session";
  const diffMin = Math.max(0, Math.round((nowMs - lastServed.at) / 60_000));
  const ago = diffMin === 0 ? "just now" : `${diffMin} min ago`;
  return `Last fallback served by ${SOURCE_NAMES[lastServed.source]}, ${ago}`;
}

export default function SourceStatusPanel() {
  const canHover = useCanHover();
  const reducedMotion = usePrefersReducedMotion();
  const activeEngine = useActivePlaybackEngine();
  const ytApiStatus: YouTubeApiStatus = useSyncExternalStore(
    subscribeYouTubeApiStatus,
    getYouTubeApiStatus,
    () => "idle",
  );

  const [data, setData] = useState<HealthOk | null>(null);
  const [loading, setLoading] = useState(true);
  const [deepLoading, setDeepLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const fetchHealth = useCallback(async (deep: boolean) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    if (deep) {
      setDeepLoading(true);
    } else {
      setLoading(true);
    }
    setError(null);

    try {
      const res = await fetch(getApiUrl(deep ? "/api/health?deep=1" : "/api/health"), {
        signal: controller.signal,
        cache: "no-store",
      });
      const json = (await res.json()) as HealthResponse;
      if (controller.signal.aborted) return;
      if (!res.ok || !json.ok) {
        const msg = !json.ok && json.message ? json.message : "Could not check source status";
        setError(msg);
        return;
      }
      setData(json);
    } catch (err) {
      if (controller.signal.aborted) return;
      if ((err as Error)?.name === "AbortError") return;
      setError("Could not reach the server to check source status.");
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
        setDeepLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    (async () => {
      try {
        const res = await fetch(getApiUrl("/api/health"), {
          signal: controller.signal,
          cache: "no-store",
        });
        const json = (await res.json()) as HealthResponse;
        if (controller.signal.aborted) return;
        if (!res.ok || !json.ok) {
          const msg = !json.ok && json.message ? json.message : "Could not check source status";
          setError(msg);
          return;
        }
        setData(json);
      } catch (err) {
        if (controller.signal.aborted) return;
        if ((err as Error)?.name === "AbortError") return;
        setError("Could not reach the server to check source status.");
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();
    return () => {
      controller.abort();
      abortRef.current?.abort();
    };
  }, []);

  const statusAnnouncement = deepLoading
    ? "Running full source check…"
    : loading
      ? "Loading source status…"
      : error
        ? `Source check failed: ${error}`
        : data
          ? data.deep
            ? "Full source check complete."
            : "Source status loaded."
          : "";

  const headerAction = (
    <button
      type="button"
      onClick={() => void fetchHealth(true)}
      disabled={loading || deepLoading}
      aria-busy={deepLoading}
      className={cn(
        "min-h-11 shrink-0 rounded-lg border border-border bg-surface px-3.5 text-xs font-semibold text-text",
        "transition-colors duration-[var(--dur-micro)] hover:border-accent/50 hover:bg-surface-2 active:scale-[0.98]",
        "disabled:opacity-50",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
      )}
    >
      {deepLoading ? "Checking…" : "Run full check"}
    </button>
  );

  return (
    <SettingsSection
      id="sources"
      title="Source status"
      description="Public, keyless playback using the official YouTube IFrame Player with iTunes 30-second preview fallback."
    >
      <PanelCard
        icon={TrendingUp}
        title="Playback sources"
        subtitle={
          data
            ? formatLastServed(data.recent.lastServed, data.checkedAt)
            : "Checking recent preview fallback activity"
        }
        header={headerAction}
        padded={false}
        footer="Run full check probes the public iTunes preview search endpoint live."
      >
        <div className="sr-only" aria-live="polite">
          {statusAnnouncement}
        </div>

        {loading && !data ? (
          <div className="space-y-3 p-4 sm:p-5" aria-busy="true">
            {SOURCE_ORDER.map((s) => (
              <div
                key={s.id}
                className={cn(
                  "h-12 rounded-lg bg-surface-2",
                  !reducedMotion && "animate-pulse",
                )}
              />
            ))}
          </div>
        ) : error && !data ? (
          <div className="flex flex-col items-start justify-between gap-3 p-4 sm:flex-row sm:items-center sm:p-5">
            <div>
              <p className="text-sm font-semibold text-danger">Status unavailable</p>
              <p className="mt-0.5 text-xs text-muted">{error}</p>
            </div>
            <button
              type="button"
              onClick={() => void fetchHealth(false)}
              className={cn(
                "min-h-11 shrink-0 rounded-lg border border-danger/35 bg-surface px-4 text-xs font-semibold text-danger",
                "transition-colors duration-[var(--dur-micro)] hover:bg-danger/[0.06]",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
              )}
            >
              Retry
            </button>
          </div>
        ) : (
          <>
            {error && (
              <div
                role="status"
                className="flex items-center justify-between gap-3 border-b border-border bg-danger/[0.05] px-4 py-3 text-xs text-danger sm:px-5"
              >
                <span>{error}</span>
                <button
                  type="button"
                  onClick={() => void fetchHealth(true)}
                  className="min-h-11 shrink-0 rounded-md px-3 font-semibold underline underline-offset-2"
                >
                  Retry
                </button>
              </div>
            )}

            <SettingsRow
              canHover={canHover}
              icon={ytApiStatus === "unavailable" ? X : Check}
              tone={ytApiStatus === "unavailable" ? "danger" : "accent"}
              label="YouTube IFrame Player (Primary)"
              description={
                ytApiStatus === "ready"
                  ? activeEngine === "youtube-iframe"
                    ? "Official browser player · Active engine"
                    : "Official browser player · Ready"
                  : ytApiStatus === "loading"
                    ? "Official browser player · Loading IFrame API"
                    : ytApiStatus === "unavailable"
                      ? "IFrame API blocked or unreachable — using 30-second previews"
                      : "Official browser player · Initializes on play"
              }
              control={
                <div className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                  <span
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold",
                      ytApiStatus === "unavailable"
                        ? "bg-danger/15 text-danger"
                        : "bg-accent/15 text-accent",
                    )}
                  >
                    {ytApiStatus === "unavailable" ? (
                      <X className="h-3.5 w-3.5" aria-hidden />
                    ) : (
                      <Check className="h-3.5 w-3.5" aria-hidden />
                    )}
                    {ytApiStatus === "ready"
                      ? activeEngine === "youtube-iframe"
                        ? "Active"
                        : "Ready"
                      : ytApiStatus === "loading"
                        ? "Loading"
                        : ytApiStatus === "unavailable"
                          ? "Fallback"
                          : "Primary"}
                  </span>
                  <span className="text-[11px] text-muted">Client-side</span>
                </div>
              }
            />

            <div className="border-y border-border bg-surface-2/40 px-4 py-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted sm:px-5">
              Fallback preview
            </div>

            {SOURCE_ORDER.map((item) => {
              const entry = data?.sources[item.id];
              const status = deriveStatus(entry);
              const failureSentence = describeFailureKind(entry?.lastFailureKind);
              const descParts = [item.role];
              if (entry && (entry.okCount > 0 || entry.failCount > 0)) {
                descParts.push(`${entry.okCount} ok / ${entry.failCount} failed`);
              }
              if (failureSentence) {
                descParts.push(`Last issue: ${failureSentence}`);
              }

              const StatusIcon =
                status === "Working"
                  ? Check
                  : status === "Not working"
                    ? X
                    : Clock;
              const tone =
                status === "Working"
                  ? "accent"
                  : status === "Not working"
                    ? "danger"
                    : "muted";

              return (
                <SettingsRow
                  key={item.id}
                  canHover={canHover}
                  icon={StatusIcon}
                  tone={tone}
                  label={item.name}
                  description={descParts.join(" · ")}
                  control={
                    <div className="flex shrink-0 flex-col items-end gap-0.5 text-right">
                      <span
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold",
                          status === "Working" && "bg-accent/15 text-accent",
                          status === "Not working" && "bg-danger/15 text-danger",
                          status === "Unknown" && "bg-surface-2 text-muted",
                        )}
                      >
                        <StatusIcon className="h-3.5 w-3.5" aria-hidden />
                        {status}
                      </span>
                      <span className="text-[11px] text-muted tabular-nums">
                        {entry?.probe ? `${entry.probe.latencyMs} ms` : "Not probed"}
                      </span>
                    </div>
                  }
                />
              );
            })}
          </>
        )}
      </PanelCard>
    </SettingsSection>
  );
}
