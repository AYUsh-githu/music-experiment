import type { MetadataRoute } from "next";
import { THEME_COLOR } from "@/lib/client/theme";

/**
 * Web App Manifest (`/manifest.webmanifest`) making Sonic installable as a PWA
 * cleanly without registering any offline service worker (playback relies on
 * live API streams).
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Sonic — Free Music Streaming",
    short_name: "Sonic",
    description:
      "A keyless, personal music streaming app. For personal testing/education only.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: THEME_COLOR.dark,
    theme_color: THEME_COLOR.dark,
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
