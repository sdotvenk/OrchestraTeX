import { describe, expect, it } from "vitest";
import config from "../../../src-tauri/tauri.conf.json";

describe("desktop content security policies", () => {
  it.each([
    config.app.security.csp,
    config.app.security.devCsp,
  ])("limits scripts to packaged assets and Tauri-generated hashes", (policy) => {
    const scripts = policy
      .split(";")
      .find((directive) => directive.trim().startsWith("script-src "));
    expect(scripts?.trim()).toBe("script-src 'self'");
    expect(config.app.security).not.toHaveProperty("dangerousDisableAssetCspModification");
    expect(config.app).not.toHaveProperty("withGlobalTauri", true);
  });
});
