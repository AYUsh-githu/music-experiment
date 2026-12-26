import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPersistedSettingsPayload,
  parseStoredSettings,
} from "@/lib/client/settings";
import { resolveTheme } from "@/lib/client/theme";

describe("settings & theme resolution", () => {
  it("resolves theme identically through resolveTheme when nothing is stored", () => {
    const lightOs = parseStoredSettings(null, true);
    assert.equal(lightOs.settings.theme, resolveTheme(undefined, true));
    assert.equal(lightOs.settings.theme, "light");
    assert.equal(lightOs.explicitTheme, undefined);

    const darkOs = parseStoredSettings(null, false);
    assert.equal(darkOs.settings.theme, resolveTheme(undefined, false));
    assert.equal(darkOs.settings.theme, "dark");
    assert.equal(darkOs.explicitTheme, undefined);
  });

  it("does not persist a theme the user never explicitly chose", () => {
    const { settings, explicitTheme } = parseStoredSettings(
      JSON.stringify({ radio: false }),
      true,
    );
    assert.equal(settings.theme, "light");
    assert.equal(settings.radio, false);
    assert.equal(explicitTheme, undefined);

    const payload = buildPersistedSettingsPayload(settings, explicitTheme);
    assert.equal("theme" in payload, false);
    assert.deepEqual(payload, {
      quality: "best",
      artworkSize: "large",
      radio: false,
    });
  });

  it("persists explicit theme choices and lets them override OS preference", () => {
    const { settings, explicitTheme } = parseStoredSettings(
      JSON.stringify({ theme: "dark", quality: "low" }),
      true,
    );
    assert.equal(settings.theme, "dark");
    assert.equal(settings.quality, "low");
    assert.equal(explicitTheme, "dark");

    const payload = buildPersistedSettingsPayload(settings, explicitTheme);
    assert.equal(payload.theme, "dark");
  });
});
