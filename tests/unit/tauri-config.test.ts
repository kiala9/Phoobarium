import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type TauriWindowConfig = {
  label?: string;
  dragDropEnabled?: boolean;
};

type TauriConfig = {
  app?: {
    windows?: TauriWindowConfig[];
  };
  bundle?: {
    windows?: {
      nsis?: {
        template?: string;
        installerHooks?: string;
      };
    };
  };
};

const config = JSON.parse(
  readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"),
) as TauriConfig;

describe("Tauri Windows drag-and-drop configuration", () => {
  it("leaves HTML5 drag events available to the main WebView", () => {
    const mainWindow = config.app?.windows?.find((window) => window.label === "main");
    expect(mainWindow?.dragDropEnabled).toBe(false);
  });
});

describe("NSIS predecessor-aware installer", () => {
  const hooks = readFileSync(new URL("../../src-tauri/nsis/hooks.nsh", import.meta.url), "utf8");
  const template = readFileSync(new URL("../../src-tauri/nsis/installer.nsi", import.meta.url), "utf8");

  it("points the bundle at the local NSIS template and hooks", () => {
    expect(config.bundle?.windows?.nsis?.template).toBe("nsis/installer.nsi");
    expect(config.bundle?.windows?.nsis?.installerHooks).toBe("nsis/hooks.nsh");
  });

  it("defaults per-user installs under LocalAppData\\Programs and recognizes Foobaka names", () => {
    expect(template).toContain('$LOCALAPPDATA\\Programs\\${PRODUCTNAME}');
    expect(template).toContain("Call ResolvePhoobariumInstallDir");
    expect(template).toContain("Call DetectPhoobariumPredecessor");
    expect(hooks).toContain("Foobaka Next");
    expect(hooks).toContain("${MANUKEY}\\Foobaka");
    expect(hooks).toContain("Phoobarium-Nsis-Smoke-");
  });
});
