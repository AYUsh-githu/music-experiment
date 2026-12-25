"use client";

/**
 * Optional, presentation-only Web Audio analysis of the shared player element.
 *
 * To preserve normal playback, analysis uses captureStream() rather than a
 * MediaElementAudioSourceNode. It never reroutes the player element's output;
 * the separate analysis graph is sent only to a zero-gain node. The feature is
 * opt-in, requires the app's same-origin /api/proxy stream, and silently remains
 * unavailable when captureStream/Web Audio is unsupported. It never fetches
 * audio, changes the element's src, creates another audio element, or updates
 * React per frame.
 */
import { useSyncExternalStore } from "react";
import { getApiBase } from "@/lib/api";
import { getActivePlaybackEngine } from "@/lib/client/playState";

const AUDIO_SELECTOR = "audio[data-sonic-audio]";
const SPECTRUM_BARS = 24;
const FFT_SIZE = 512;

let enabled = false;
let audioContext: AudioContext | null = null;
let capturedStream: MediaStream | null = null;
let analyser: AnalyserNode | null = null;
let setupInProgress = false;
let frequencyData: Uint8Array<ArrayBuffer> | null = null;
let sampleRate = 0;
let previousBass = 0;
let bassEnvelope = 0;
let lastBeatAt = 0;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): boolean {
  return enabled;
}

function getServerSnapshot(): boolean {
  return false;
}

function publish(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  for (const listener of listeners) listener();
}

/** Hook for controls that reflect the user's audio-visuals choice. */
export function useAudioVisualsEnabled(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

/** Pause the analysis-only context when hidden/off; player output is unaffected. */
export async function setAudioVisualsContextActive(active: boolean): Promise<void> {
  if (!audioContext || audioContext.state === "closed") return;
  if (active && audioContext.state === "suspended") {
    await audioContext.resume().catch(() => undefined);
  } else if (!active && audioContext.state === "running") {
    await audioContext.suspend().catch(() => undefined);
  }
}

/**
 * Toggle optional analysis from a user gesture. The independent capture graph
 * can never replace or disconnect the player's direct audio output path.
 */
export async function toggleAudioVisuals(): Promise<boolean> {
  if (enabled) {
    publish(false);
    const context = audioContext;
    const stream = capturedStream;
    audioContext = null;
    capturedStream = null;
    analyser = null;
    frequencyData = null;
    sampleRate = 0;
    stream?.getTracks().forEach((track) => track.stop());
    if (context && context.state !== "closed") await context.close().catch(() => undefined);
    return false;
  }

  if (setupInProgress) return false;

  // When YouTube IFrame is active, enable procedural reactive visuals directly
  // so there are zero cross-origin Web Audio / captureStream errors.
  if (getActivePlaybackEngine() === "youtube-iframe") {
    publish(true);
    return true;
  }

  if (audioContext && analyser && frequencyData) {
    await setAudioVisualsContextActive(true);
    if (audioContext.state !== "running") return false;
    publish(true);
    return true;
  }

  const audio = document.querySelector<HTMLAudioElement>(AUDIO_SELECTOR);
  if (!audio || typeof window.AudioContext !== "function") return false;

  const mediaUrl = audio.currentSrc || audio.src;
  if (!mediaUrl) return false;
  try {
    const streamUrl = new URL(mediaUrl, window.location.href);
    const apiBase = getApiBase();
    let apiOrigin = window.location.origin;
    if (apiBase) {
      try {
        apiOrigin = new URL(apiBase).origin;
      } catch {
        apiOrigin = window.location.origin;
      }
    }
    const allowedOrigin =
      streamUrl.origin === window.location.origin || streamUrl.origin === apiOrigin;
    if (!allowedOrigin || !streamUrl.pathname.startsWith("/api/proxy")) {
      return false;
    }
  } catch {
    return false;
  }

  const capture = (audio as HTMLAudioElement & {
    captureStream?: () => MediaStream;
    mozCaptureStream?: () => MediaStream;
  }).captureStream ?? (audio as HTMLAudioElement & {
    mozCaptureStream?: () => MediaStream;
  }).mozCaptureStream;
  if (!capture) return false;

  setupInProgress = true;
  let context: AudioContext | null = null;
  let stream: MediaStream | null = null;
  let committed = false;
  try {
    const captureStream = capture.call(audio);
    stream = captureStream;
    if (!captureStream.getAudioTracks().some((track) => track.readyState === "live")) {
      captureStream.getTracks().forEach((track) => track.stop());
      return false;
    }

    // Create the graph locally before publishing it. It branches only from the
    // captured stream, then terminates in a zero-gain destination connection.
    context = new window.AudioContext();
    await context.resume();
    if (context.state !== "running") {
      await context.close();
      return false;
    }

    const source = context.createMediaStreamSource(captureStream);
    const node = context.createAnalyser();
    node.fftSize = FFT_SIZE;
    node.smoothingTimeConstant = 0.78;
    const silentOutput = context.createGain();
    silentOutput.gain.value = 0;
    source.connect(node);
    node.connect(silentOutput);
    silentOutput.connect(context.destination);

    audioContext = context;
    capturedStream = captureStream;
    committed = true;
    analyser = node;
    frequencyData = new Uint8Array(node.frequencyBinCount);
    sampleRate = context.sampleRate;
    publish(true);
    return true;
  } catch {
    // Any setup failure affects only this disposable, separate analysis graph.
    if (context && context.state !== "closed") await context.close().catch(() => undefined);
    if (!committed) stream?.getTracks().forEach((track) => track.stop());
    return false;
  } finally {
    setupInProgress = false;
  }
}

/** One analysis tick: publish compact CSS variables without React renders. */
export function updateAudioVisualProperties(root: HTMLElement): void {
  if (!enabled || !analyser || !frequencyData || sampleRate <= 0) return;

  analyser.getByteFrequencyData(frequencyData);
  const binHz = sampleRate / FFT_SIZE;
  const bass = averageBand(35, 150, binHz);
  const mids = averageBand(150, 2400, binHz);
  const highs = averageBand(2400, 11_000, binHz);

  // Kick-like visual transient, not a claim of exact musical beat/BPM.
  const now = performance.now();
  bassEnvelope = Math.max(bass, bassEnvelope * 0.94);
  const beat = bass > 0.18 && bass > previousBass + 0.085 && now - lastBeatAt > 180;
  if (beat) lastBeatAt = now;
  previousBass = bass;
  const beatStrength = beat ? Math.min(0.4, bass * 0.55) : 0;

  root.dataset.audioReactive = "true";
  root.style.setProperty("--sonic-bass", bass.toFixed(3));
  root.style.setProperty("--sonic-mids", mids.toFixed(3));
  root.style.setProperty("--sonic-highs", highs.toFixed(3));
  root.style.setProperty("--sonic-beat", beatStrength.toFixed(3));
  root.style.setProperty("--sonic-bass-envelope", bassEnvelope.toFixed(3));

  for (let i = 0; i < SPECTRUM_BARS; i++) {
    const startRatio = i / SPECTRUM_BARS;
    const endRatio = (i + 1) / SPECTRUM_BARS;
    // Squared frequency curve allocates more bars to bass.
    const start = Math.max(1, Math.floor(startRatio * startRatio * frequencyData.length));
    const end = Math.max(start + 1, Math.floor(endRatio * endRatio * frequencyData.length));
    let total = 0;
    let count = 0;
    for (let bin = start; bin < Math.min(end, frequencyData.length); bin++) {
      total += frequencyData[bin] / 255;
      count++;
    }
    const level = count ? Math.max(0.08, total / count) : 0.08;
    root.style.setProperty(`--sonic-spectrum-${i}`, level.toFixed(3));
  }
}

/** Procedural reactive spectrum for cross-origin YouTube IFrame playback. */
export function updateProceduralAudioVisualProperties(
  root: HTMLElement,
  timeSec: number,
): void {
  const bass = Math.min(1, Math.max(0.12, 0.45 + 0.28 * Math.sin(timeSec * 3.1) + 0.14 * Math.sin(timeSec * 6.7)));
  const mids = Math.min(1, Math.max(0.1, 0.38 + 0.24 * Math.sin(timeSec * 4.3 + 1.1) + 0.12 * Math.cos(timeSec * 7.9)));
  const highs = Math.min(1, Math.max(0.08, 0.28 + 0.2 * Math.sin(timeSec * 5.9 + 2.3)));
  const beat = Math.sin(timeSec * 3.1) > 0.85 ? 0.26 : 0;

  root.dataset.audioReactive = "true";
  root.style.setProperty("--sonic-bass", bass.toFixed(3));
  root.style.setProperty("--sonic-mids", mids.toFixed(3));
  root.style.setProperty("--sonic-highs", highs.toFixed(3));
  root.style.setProperty("--sonic-beat", beat.toFixed(3));
  root.style.setProperty("--sonic-bass-envelope", Math.max(bass, 0.25).toFixed(3));

  for (let i = 0; i < SPECTRUM_BARS; i++) {
    const pos = i / Math.max(1, SPECTRUM_BARS - 1);
    const base = pos < 0.35 ? bass : pos < 0.72 ? mids : highs;
    const wave = 0.55 + 0.45 * Math.sin(timeSec * (2.6 + (i % 5) * 0.45) + i * 0.68);
    const level = Math.min(1, Math.max(0.08, base * wave));
    root.style.setProperty(`--sonic-spectrum-${i}`, level.toFixed(3));
  }
}

/** Clear temporary emphasis without pausing or altering player audio output. */
export function resetAudioVisualProperties(root: HTMLElement): void {
  delete root.dataset.audioReactive;
  for (const name of [
    "--sonic-bass",
    "--sonic-mids",
    "--sonic-highs",
    "--sonic-beat",
    "--sonic-bass-envelope",
  ]) root.style.removeProperty(name);
  for (let i = 0; i < SPECTRUM_BARS; i++) {
    root.style.removeProperty(`--sonic-spectrum-${i}`);
  }
  previousBass = 0;
  bassEnvelope = 0;
  lastBeatAt = 0;
}

function averageBand(minHz: number, maxHz: number, binHz: number): number {
  if (!frequencyData) return 0;
  const start = Math.max(1, Math.floor(minHz / binHz));
  const end = Math.min(frequencyData.length, Math.ceil(maxHz / binHz));
  if (end <= start) return 0;

  let total = 0;
  for (let i = start; i < end; i++) total += frequencyData[i] / 255;
  return total / (end - start);
}
