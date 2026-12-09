/**
 * App identity facts for the About panel.
 *
 * WHY read package.json instead of writing a version literal in a component: the
 * reference mock shows "Version 1.0.0". A hardcoded version is a number that
 * silently rots — the next release would ship an About page that lies.
 * `resolveJsonModule` is on, so the manifest stays the single source and
 * bundling it costs about a kilobyte.
 *
 * The NAME is deliberately NOT taken from the manifest: `package.json` says
 * `"name": "practice"` (the create-next-app default, and `private`, so it is
 * never published). The product is called what the document title calls it —
 * "Sonic" in `src/app/layout.tsx`.
 */

import pkg from "../../package.json";

/** Product name as it appears in the UI and the <title>. */
export const APP_NAME = "Sonic";
/** Release version, straight from the manifest. */
export const APP_VERSION: string = pkg.version ?? "0.0.0";
