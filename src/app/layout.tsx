import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import Shell from "@/components/layout/Shell";
import AppProviders from "@/components/player/AppProviders";
import ThemeScript from "@/components/theme/ThemeScript";
import { DEFAULT_THEME, THEME_COLOR } from "@/lib/client/theme";
import "./globals.css";

const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });

export const metadata: Metadata = {
  title: {
    default: "Sonic — Free Music Streaming",
    template: "%s · Sonic — Free Music Streaming",
  },
  description:
    "A keyless, personal music streaming app. For personal testing/education only.",
  openGraph: {
    title: "Sonic — Free Music Streaming",
    description:
      "A keyless, personal music streaming app powered by the official YouTube IFrame Player with iTunes 30-second preview fallback.",
    type: "website",
    siteName: "Sonic",
  },
  icons: {
    icon: [
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    title: "Sonic",
    statusBarStyle: "black-translucent",
  },
};

/**
 * Viewport: `viewportFit: cover` lets the UI paint edge-to-edge under iPhone
 * notches (env(safe-area-inset-*)).
 *
 * Phase 9: `themeColor` now has BOTH values behind
 * `prefers-color-scheme`, because the app no longer has one background. These
 * are the only duplicated colour constants in the codebase — a meta tag cannot
 * resolve `var(--bg)` and it is read before the stylesheet applies, so it cannot
 * be derived at runtime without leaving the wrong bar colour on the first frame.
 * ThemeScript then rewrites the tag once the stored choice is known (an explicit
 * user choice must beat the OS preference). Keep both entries in step with `--bg`
 * in globals.css.
 */
export const viewport: Viewport = {
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: THEME_COLOR.dark },
    { media: "(prefers-color-scheme: light)", color: THEME_COLOR.light },
  ],
  // `colorScheme` sets the UA's preferred scheme for the initial paint, before
  // any CSS or script runs — the first line of defence against a white flash
  // for a dark-theme user (and vice versa).
  colorScheme: "light dark",
};

/**
 * Root layout (server component).
 *
 * The player lives here so playback survives route changes: AppProviders is the
 * client boundary that supplies the global PlayerContext (a single shared
 * <audio> element) and renders the persistent mini-player bar. The server
 * Shell stays a server component; the provider/client tree hangs off it as a
 * child, so only the minimal player subtree is hydrated.
 *
 * THEME (Phase 9): the server writes `data-theme={DEFAULT_THEME}` here as a
 * static, non-authoritative default — it is what an un-hydrated/JS-disabled
 * visitor gets, and it keeps the first byte of HTML self-consistent instead of
 * leaving the attribute undefined. It cannot know the STORED choice (that lives
 * in localStorage, not a cookie, because a cookie-backed theme would make every
 * route dynamic); ThemeScript runs in `<head>` before first paint and overwrites
 * the attribute along with the `dark` class, `color-scheme` and the theme-color
 * meta. `suppressHydrationWarning` is therefore required here and ONLY here:
 * React must not "repair" an attribute this codebase means for a script to own.
 * It suppresses the warning for that element's own attributes, not for its
 * subtree, so no real hydration mismatch is hidden by it.
 */
export default function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <html
      lang="en"
      data-theme={DEFAULT_THEME}
      suppressHydrationWarning
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        {/* Blocking, pre-paint: resolves the stored theme and paints the right
            palette on the first frame. See components/theme/ThemeScript.tsx. */}
        <ThemeScript />
      </head>
      <body className="min-h-full bg-bg text-text">
        <Shell>
          <AppProviders>{children}</AppProviders>
        </Shell>
      </body>
    </html>
  );
}
