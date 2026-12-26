/**
 * Music source abstraction — every search/metadata/preview call goes through
 * this interface so route handlers stay decoupled from specific backends.
 */
import type { Track, SearchOpts, StreamResult, StreamAttempt } from "@/lib/types";

/** A pluggable public music backend. */
export interface MusicSource {
  /** 'youtube' supplies search/related metadata via youtubei.js; 'itunes' supplies 30s preview fallbacks. */
  id: "youtube" | "itunes";
  /** Returns normalized tracks for a search query. Never throws for bad input. */
  search(q: string, opts?: SearchOpts): Promise<Track[]>;
  /** Resolves a playable preview URL when supported. */
  getStream(id: string): Promise<StreamResult>;
  /** Tracks similar to the given one, for radio autoplay. */
  getRelated(id: string): Promise<Track[]>;
  /** Cheap health probe, cached ~60s by the caller. */
  isAvailable(): Promise<boolean>;
}

/** Structured error thrown by sources / proxies. */
export interface ServiceError {
  ok: false;
  code: string;
  message: string;
  source?: "youtube" | "itunes";
  attempts?: StreamAttempt[];
}
