"use client";

import { useId, useRef, useState, type ChangeEvent } from "react";
import {
  PanelCard,
  SettingsRow,
  SettingsSection,
} from "@/components/settings/SettingsBlocks";
import { cn } from "@/components/track/cn";
import { ArrowRight, Check, Clock, Library, X } from "@/components/ui/icons";
import { useCanHover } from "@/hooks/useCanHover";
import { usePrefersReducedMotion } from "@/hooks/usePrefersReducedMotion";
import {
  applyLibraryImport,
  isIndexedDbAvailable,
  readLibrarySnapshot,
} from "@/lib/client/db";
import {
  BACKUP_MAX_BYTES,
  buildBackup,
  formatBackupFilename,
  parseBackup,
  planImport,
  type BackupParseReport,
  type ImportMode,
  type SonicLibraryBackup,
} from "@/lib/client/libraryBackup";
import { useAppSettings } from "@/lib/client/settings";
import { toast } from "@/lib/client/toast";
import type { DialogApi } from "@/lib/client/useDialog";

interface StagedImport {
  fileName: string;
  backup: SonicLibraryBackup;
  report: BackupParseReport;
}

export default function LibraryBackupPanel({ dialog }: { dialog: DialogApi }) {
  const canHover = useCanHover();
  const reducedMotion = usePrefersReducedMotion();
  const [settings, setSettings] = useAppSettings();
  const [idbAvailable] = useState<boolean>(() =>
    typeof window === "undefined" ? true : isIndexedDbAvailable(),
  );

  const fileInputId = useId();
  const restoreSettingsId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [busy, setBusy] = useState(false);
  const [staged, setStaged] = useState<StagedImport | null>(null);
  const [mode, setMode] = useState<ImportMode>("merge");
  const [restoreSettings, setRestoreSettings] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const handleExport = async () => {
    if (!idbAvailable || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const snapshot = await readLibrarySnapshot();
      const backup = buildBackup(snapshot, { settings });
      const blob = new Blob([JSON.stringify(backup, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = formatBackupFilename();
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1_000);

      const summary = `Exported ${backup.counts.favorites} favourites, ${backup.counts.playlists} playlists, and ${backup.counts.history} history entries.`;
      setStatusMsg(summary);
      toast.success("Library backup downloaded");
    } catch {
      const msg = "Could not read your library for export.";
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Reset input so re-selecting the same file after fixing/cancelling still fires onChange.
    e.target.value = "";
    if (!file) return;

    setErrorMsg(null);
    setStatusMsg(null);
    setStaged(null);
    setMode("merge");
    setRestoreSettings(false);

    if (file.size > BACKUP_MAX_BYTES) {
      const mb = Math.ceil(file.size / (1024 * 1024));
      setErrorMsg(`File "${file.name}" is ${mb} MB, which exceeds the 25 MB limit.`);
      return;
    }

    try {
      const text = await file.text();
      const result = parseBackup(text);
      if (!result.ok) {
        setErrorMsg(result.error);
        return;
      }
      setStaged({
        fileName: file.name,
        backup: result.backup,
        report: result.report,
      });
      setStatusMsg(
        `Ready to import ${result.report.counts.favorites} favourites, ${result.report.counts.playlists} playlists, and ${result.report.counts.history} history entries.`,
      );
    } catch {
      setErrorMsg("Could not read that file as UTF-8 text.");
    }
  };

  const handleConfirmImport = async () => {
    if (!staged || !idbAvailable || busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const current = await readLibrarySnapshot();
      if (mode === "replace") {
        const confirmed = await dialog.confirm({
          title: "Replace library with backup?",
          message:
            `This overwrites your current ${current.favorites.length} favourites, ` +
            `${current.history.length} history entries, and ${current.playlists.length} playlists ` +
            `with ${staged.report.counts.favorites} favourites, ${staged.report.counts.history} history entries, ` +
            `and ${staged.report.counts.playlists} playlists from the backup. This cannot be undone.`,
          confirmLabel: "Replace library",
          danger: true,
        });
        if (!confirmed) {
          setBusy(false);
          return;
        }
      }

      const plan = planImport(current, staged.backup, mode, {
        restoreSettings: restoreSettings && staged.report.hasSettings,
      });
      const writeRes = await applyLibraryImport(plan);
      if (!writeRes.ok) {
        setErrorMsg(writeRes.error);
        toast.error(writeRes.error);
        return;
      }

      if (plan.settings) {
        setSettings(plan.settings);
      }

      const summary =
        mode === "replace"
          ? `Library replaced: ${plan.summary.totalFavorites} favourites, ${plan.summary.totalPlaylists} playlists, and ${plan.summary.totalHistory} history entries.`
          : `Merged backup: +${plan.summary.addedFavorites} favourites, +${plan.summary.addedPlaylists} new playlists (${plan.summary.addedPlaylistTracks} tracks added), ${plan.summary.totalHistory} history entries total.`;

      setStaged(null);
      setStatusMsg(summary);
      toast.success("Library backup imported");
    } catch {
      const msg = "Import failed before any library changes were saved.";
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  };

  const transitionCls = reducedMotion
    ? ""
    : "transition-colors duration-[var(--dur-micro)]";

  return (
    <SettingsSection
      id="data"
      title="Backup"
      description="Export a copy of your library to keep or move between browsers."
    >
      <PanelCard
        icon={Library}
        title="Library backup"
        subtitle="Portable JSON archive stored only where you save it."
        footer="Exported backup files include your favourites, playlists, preferences, and recent listening history, and never leave this device."
        padded={false}
      >
        {!idbAvailable && (
          <div
            role="status"
            className="border-b border-border bg-surface-2/60 px-4 py-3 text-xs text-muted sm:px-5"
          >
            Browser storage (IndexedDB) is disabled or blocked in this session, so
            library export and import are unavailable.
          </div>
        )}

        <SettingsRow
          canHover={canHover}
          icon={ArrowRight}
          tone="accent"
          label="Export library"
          description="Download favourites, playlists, history, and preferences as JSON."
          control={
            <button
              type="button"
              disabled={!idbAvailable || busy}
              onClick={() => void handleExport()}
              className={cn(
                "min-h-11 shrink-0 rounded-lg border border-border px-3.5 text-xs font-semibold text-text",
                transitionCls,
                "hover:bg-surface-2 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-50",
                "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
              )}
            >
              Export JSON
            </button>
          }
        />

        <SettingsRow
          canHover={canHover}
          icon={Clock}
          label="Import backup"
          description="Choose a saved sonic-library JSON file to preview before applying."
          htmlFor={fileInputId}
          control={
            <div className="flex shrink-0 items-center gap-2">
              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept=".json,application/json"
                disabled={!idbAvailable || busy}
                onChange={(e) => void handleFileChange(e)}
                className="sr-only"
              />
              <label
                htmlFor={fileInputId}
                tabIndex={idbAvailable && !busy ? 0 : -1}
                onKeyDown={(e) => {
                  if ((e.key === "Enter" || e.key === " ") && idbAvailable && !busy) {
                    e.preventDefault();
                    fileInputRef.current?.click();
                  }
                }}
                aria-disabled={!idbAvailable || busy}
                className={cn(
                  "inline-flex min-h-11 cursor-pointer items-center rounded-lg border border-border px-3.5 text-xs font-semibold text-text",
                  transitionCls,
                  "hover:bg-surface-2 active:scale-[0.97]",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
                  (!idbAvailable || busy) && "pointer-events-none opacity-50",
                )}
              >
                Choose file
              </label>
            </div>
          }
        />

        {staged && (
          <div className="border-t border-border bg-surface-2/40 px-4 py-4 sm:px-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-semibold text-text">
                Preview: <span className="font-mono">{staged.fileName}</span>
              </p>
              <span className="text-xs text-muted">
                {staged.report.counts.favorites} favourites ·{" "}
                {staged.report.counts.playlists} playlists ·{" "}
                {staged.report.counts.history} history
              </span>
            </div>

            {staged.report.skippedCount > 0 && (
              <p className="mt-2 text-xs text-warning">
                Skipped {staged.report.skippedCount} invalid item
                {staged.report.skippedCount === 1 ? "" : "s"}
                {staged.report.skippedReasons[0]
                  ? ` (${staged.report.skippedReasons[0]})`
                  : ""}
                .
              </p>
            )}

            {staged.report.warnings.map((warn, i) => (
              <p key={i} className="mt-1.5 text-xs text-muted">
                {warn}
              </p>
            ))}

            <fieldset className="mt-3">
              <legend className="text-xs font-medium text-text">Import mode</legend>
              <div
                role="radiogroup"
                aria-label="Import mode"
                className="mt-1.5 flex flex-wrap gap-2"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "merge"}
                  onClick={() => setMode("merge")}
                  className={cn(
                    "min-h-11 rounded-lg border px-3.5 text-xs font-semibold",
                    transitionCls,
                    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
                    mode === "merge"
                      ? "border-accent bg-accent/15 text-accent"
                      : "border-border text-text hover:bg-surface-2",
                  )}
                >
                  Merge (keep existing)
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "replace"}
                  onClick={() => setMode("replace")}
                  className={cn(
                    "min-h-11 rounded-lg border px-3.5 text-xs font-semibold",
                    transitionCls,
                    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
                    mode === "replace"
                      ? "border-danger bg-danger/15 text-danger"
                      : "border-border text-text hover:bg-surface-2",
                  )}
                >
                  Replace existing
                </button>
              </div>
            </fieldset>

            <div className="mt-3 flex items-center gap-2.5">
              <input
                id={restoreSettingsId}
                type="checkbox"
                checked={restoreSettings}
                disabled={!staged.report.hasSettings}
                onChange={(e) => setRestoreSettings(e.target.checked)}
                className="h-5 w-5 accent-[var(--accent)]"
              />
              <label
                htmlFor={restoreSettingsId}
                className={cn(
                  "text-xs",
                  staged.report.hasSettings ? "text-text" : "text-muted",
                )}
              >
                Also restore settings
                {staged.report.hasSettings ? "" : " (not present in file)"}
              </label>
            </div>

            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleConfirmImport()}
                className={cn(
                  "inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-accent px-4 text-xs font-semibold text-on-accent",
                  transitionCls,
                  "hover:opacity-90 active:scale-[0.98] disabled:opacity-50",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
                )}
              >
                <Check className="h-3.5 w-3.5" aria-hidden />
                Apply import
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setStaged(null);
                  setErrorMsg(null);
                  setStatusMsg("Import cancelled.");
                }}
                className={cn(
                  "inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-border px-3.5 text-xs font-semibold text-text",
                  transitionCls,
                  "hover:bg-surface-2 disabled:opacity-50",
                  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-2",
                )}
              >
                <X className="h-3.5 w-3.5" aria-hidden />
                Cancel
              </button>
            </div>
          </div>
        )}

        {(errorMsg || statusMsg) && (
          <div
            aria-live="polite"
            className={cn(
              "border-t border-border px-4 py-3 text-xs sm:px-5",
              errorMsg ? "text-danger" : "text-muted",
            )}
          >
            {errorMsg ?? statusMsg}
          </div>
        )}
      </PanelCard>
    </SettingsSection>
  );
}
