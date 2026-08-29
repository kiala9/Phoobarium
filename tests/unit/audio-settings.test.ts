import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAdvancedSettingRows, findNativePreferencePage } from "../../src/pages/AudioEnginePage";
import {
  backend,
  getBrowserAudioSettings,
  normalizeAudioSettingsApplyResult,
  normalizeAudioSettingsSnapshot,
  resetBrowserAudioSettings,
  STATE_CONFLICT,
  toAudioSettingsWire,
} from "../../src/services/backend";
import {
  audioSettingsActions,
  audioSettingsStore,
  canWriteAudioSettings,
  canWriteAudioSettingsGroup,
  selectAudioSettingsIsDirty,
} from "../../src/store/audioSettingsStore";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("audio settings browser preview", () => {
  beforeEach(() => {
    resetBrowserAudioSettings();
    audioSettingsActions.reset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts with the personal-beta schema, group access, and read-only components", () => {
    const snapshot = getBrowserAudioSettings();
    const state = audioSettingsStore.getState();

    expect(snapshot.schemaVersion).toBe(2);
    expect(snapshot.revision).toBe(1);
    expect(snapshot.output.devices[0].displayName).toContain("browser preview");
    expect(snapshot.output.fadingTimings).toMatchObject({
      supported: true,
      constraints: { minMs: 0, maxMs: 10_000, stepMs: 10 },
      pauseStop: { fadeInMs: 500, fadeOutMs: 800 },
    });
    expect(snapshot.output.supports.buffer).toEqual({ minMs: 50, maxMs: 30_000, stepMs: 10 });
    expect(snapshot.capabilities).toContain("audio.settings.write");
    expect(snapshot.groupAccess.output).toEqual({ read: true, write: true });
    expect(snapshot.groupAccess.components.write).toBe(false);
    expect(snapshot.components[0].file).toBe("foo_phoobarium_bridge.dll");
    expect(snapshot.decoding.decoders[0]).toMatchObject({ enabled: true, priority: 0 });
    expect(snapshot.nativePreferences.some((page) => page.name === "Networking")).toBe(true);
    expect(snapshot.replayGain.constraints?.preampWithoutRgDb).toEqual({
      min: -120,
      max: 120,
      step: 0.1,
    });
    expect(snapshot.network.proxy).toEqual({
      supported: true,
      mode: "system",
      manualAddressConfigured: true,
    });
    expect(snapshot.network.radioSongTitles).toEqual({ supported: true, enabled: true });
    expect("components" in state.draft).toBe(false);
    expect("nativePreferences" in state.draft).toBe(false);
    expect(state.dirtyGroups).toEqual([]);
    expect(selectAudioSettingsIsDirty(state)).toBe(false);
    expect(canWriteAudioSettings(snapshot)).toBe(true);
  });

  it("treats empty capabilities as strictly non-writable", () => {
    const snapshot = clone(getBrowserAudioSettings());
    snapshot.capabilities = [];
    snapshot.groupAccess.output = { read: true, write: true };

    expect(canWriteAudioSettings(snapshot)).toBe(false);
    expect(canWriteAudioSettingsGroup(snapshot, "output")).toBe(false);
  });

  it("requires global write, groupAccess.write, and the matching group capability", () => {
    const snapshot = clone(getBrowserAudioSettings());
    snapshot.groupAccess.output = { read: true, write: false, reason: "device is managed" };
    expect(canWriteAudioSettingsGroup(snapshot, "output")).toBe(false);

    snapshot.groupAccess.output.write = true;
    snapshot.capabilities = snapshot.capabilities.filter((capability) => capability !== "audio.output");
    expect(canWriteAudioSettingsGroup(snapshot, "output")).toBe(false);

    snapshot.capabilities.push("audio.output");
    expect(canWriteAudioSettingsGroup(snapshot, "output")).toBe(true);
  });

  it("normalizes an older flat Rust snapshot and legacy equalizer bands", () => {
    const snapshot = normalizeAudioSettingsSnapshot({
      revision: 7,
      capabilities: [
        "audio.settings.read",
        "audio.settings.write",
        "audio.output",
        "audio.dsp",
        "audio.replayGain",
        "audio.playback",
      ],
      output: {
        outputId: "out-1",
        deviceId: "device-1",
        bufferLength: 250,
        bitDepth: 24,
        dither: true,
        fades: false,
        devices: [{ id: "device-1", name: "USB DAC", outputId: "out-1", deviceId: "device-1" }],
      },
      dsp: {
        chain: [{
          owner: "owner-1",
          name: "EQ",
          type: "equalizer",
          data: "AQ==",
          equalizerBands: Array.from({ length: 18 }, (_, index) => index - 9),
        }],
        presets: [{ index: 0, name: "Flat", chainCount: 1 }],
        selectedPreset: 0,
      },
      replayGain: {
        sourceMode: 2,
        processingMode: 1,
        preampWithoutRg: -1,
        preampWithRg: 2,
        constraints: {
          preampWithoutRgDb: { min: -24, max: 12, step: 0.5 },
          preampWithRgDb: { min: -18, max: 6, step: 0.25 },
        },
      },
      playbackOrder: {
        active: 0,
        activeName: "Default",
        activeGuid: "default-guid",
        modes: [{ index: 0, name: "Default", guid: "default-guid" }],
      },
    });

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.output.current.bufferMs).toBe(250);
    expect(snapshot.output.devices[0].displayName).toBe("USB DAC");
    expect(snapshot.dsp.chain[0].ownerId).toBe("owner-1");
    expect(snapshot.dsp.chain[0].params?.eqBands).toHaveLength(18);
    expect(snapshot.replayGain.sourceMode).toBe("album");
    expect(snapshot.replayGain.preampWithRgDb).toBe(2);
    expect(snapshot.replayGain.constraints).toEqual({
      preampWithoutRgDb: { min: -24, max: 12, step: 0.5 },
      preampWithRgDb: { min: -18, max: 6, step: 0.25 },
    });
    expect(snapshot.playback.activeOrderId).toBe("default-guid");
    expect(snapshot.groupAccess.output.write).toBe(true);
    expect(snapshot.groupAccess.network.write).toBe(false);
    expect(snapshot.advanced.entries).toEqual([]);
  });

  it("builds a deterministic Advanced parent tree with stable metadata", () => {
    const snapshot = normalizeAudioSettingsSnapshot({
      schemaVersion: 2,
      revision: 3,
      capabilities: ["audio.settings.read", "audio.settings.write", "audio.advanced"],
      groupAccess: { advanced: { read: true, write: true } },
      advanced: {
        entries: [
          {
            guid: "child-guid",
            parentGuid: "parent-guid",
            name: "Child",
            path: ["Advanced", "Parent", "Child"],
            group: "advanced",
            type: "integer",
            currentValue: 4,
            defaultValue: 2,
            validated: true,
            writable: true,
            restartRequired: "playback",
            constraints: { min: 1, max: 8 },
          },
          {
            guid: "parent-guid",
            parentGuid: null,
            name: "Parent",
            path: ["Advanced", "Parent"],
            group: "advanced",
            type: "boolean",
            currentValue: true,
            defaultValue: false,
            validated: true,
            writable: true,
            restartRequired: "backend",
          },
        ],
      },
    });

    const rows = buildAdvancedSettingRows(snapshot.advanced.entries);
    expect(rows.map((row) => [row.setting.guid, row.depth])).toEqual([
      ["parent-guid", 0],
      ["child-guid", 1],
    ]);
    expect(rows[1].setting).toMatchObject({
      parentGuid: "parent-guid",
      type: "integer",
      currentValue: 4,
      defaultValue: 2,
      validated: true,
      writable: true,
      restartRequired: "playback",
    });
  });

  it("normalizes the typed decoder inventory and resolves exact Preferences pages", () => {
    const snapshot = normalizeAudioSettingsSnapshot({
      schemaVersion: 2,
      decoding: {
        entries: [],
        decoders: [
          {
            guid: "decoder-a",
            name: "Decoder A",
            enabled: true,
            priority: 4,
            preferencesGuid: "decoder-page",
            configurable: true,
          },
        ],
      },
      nativePreferences: [
        { guid: "network-root", parentGuid: null, name: "Networking", path: ["Networking"] },
        {
          guid: "passwords",
          parentGuid: "network-root",
          name: "Saved Passwords",
          path: ["Networking", "Saved Passwords"],
        },
      ],
    });

    expect(snapshot.decoding.decoders[0]).toEqual({
      guid: "decoder-a",
      name: "Decoder A",
      enabled: true,
      priority: 4,
      preferencesGuid: "decoder-page",
      configurable: true,
      lowMerit: false,
    });
    expect(findNativePreferencePage(snapshot.nativePreferences, "Networking/Saved Passwords")?.guid).toBe("passwords");
    expect(findNativePreferencePage(snapshot.nativePreferences, "Saved Passwords")?.guid).toBe("passwords");
  });

  it("keeps read-only decoder inventory out of apply and loads DSP presets without replaying the stale chain", () => {
    const snapshot = getBrowserAudioSettings();
    const wire = toAudioSettingsWire({
      decoding: snapshot.decoding,
      dsp: { ...snapshot.dsp, loadPreset: 1 },
      network: snapshot.network,
    });

    expect(wire.decoding).toEqual({ entries: snapshot.decoding.entries });
    expect(wire.dsp).toMatchObject({ selectedPreset: 1 });
    expect(wire.dsp).not.toHaveProperty("chain");
    expect(wire.dsp).not.toHaveProperty("loadPreset");
    expect(wire.network).toEqual({
      entries: snapshot.network.entries,
      proxy: { mode: "system" },
      radioSongTitles: { enabled: true },
    });
    expect((wire.network as { proxy: Record<string, unknown> }).proxy).not.toHaveProperty("manualAddressConfigured");
  });

  it("normalizes both canonical and legacy apply responses", () => {
    const snapshot = getBrowserAudioSettings();
    const canonical = normalizeAudioSettingsApplyResult({
      settings: snapshot,
      appliedGroups: ["network", "components", "network"],
      restartRequired: "backend",
    });
    expect(canonical.appliedGroups).toEqual(["network"]);
    expect(canonical.restartRequired).toBe("backend");

    const legacy = normalizeAudioSettingsApplyResult(snapshot, ["output"]);
    expect(legacy.settings.revision).toBe(snapshot.revision);
    expect(legacy.appliedGroups).toEqual(["output"]);
    expect(legacy.restartRequired).toBe("none");
  });

  it("tracks group edits and exposes applied groups plus restart requirements", async () => {
    const buffering = audioSettingsStore.getState().draft.buffering;
    audioSettingsActions.updateDraft({
      buffering: {
        ...buffering,
        entries: buffering.entries.map((entry) => ({ ...entry, currentValue: 64 })),
      },
    });
    expect(audioSettingsStore.getState().dirtyGroups).toEqual(["buffering"]);

    const applied = await audioSettingsActions.apply();
    expect(applied?.settings.revision).toBe(2);
    expect(applied?.appliedGroups).toEqual(["buffering"]);
    expect(applied?.restartRequired).toBe("playback");
    expect(audioSettingsStore.getState().dirtyGroups).toEqual([]);
    expect(audioSettingsStore.getState().restartRequired).toBe("playback");
    expect(audioSettingsStore.getState().draft.buffering.entries[0].currentValue).toBe(64);
  });

  it("applies all six Fading durations as one output-group draft", async () => {
    const output = audioSettingsStore.getState().draft.output;
    audioSettingsActions.updateDraft({
      output: {
        ...output,
        fadingTimings: {
          ...output.fadingTimings,
          pauseStop: { fadeInMs: 510, fadeOutMs: 810 },
          seek: { fadeInMs: 110, fadeOutMs: 120 },
          manualTrackChange: { fadeInMs: 130, fadeOutMs: 140 },
        },
      },
    });

    expect(audioSettingsStore.getState().dirtyGroups).toEqual(["output"]);
    const applied = await audioSettingsActions.apply();
    expect(applied?.appliedGroups).toEqual(["output"]);
    expect(applied?.settings.output.fadingTimings.manualTrackChange).toEqual({
      fadeInMs: 130,
      fadeOutMs: 140,
    });
  });

  it("blocks a dirty group when groupAccess revokes write permission", async () => {
    const snapshot = clone(audioSettingsStore.getState().snapshot);
    snapshot.groupAccess.output = { read: true, write: false, reason: "output locked" };
    audioSettingsStore.setState({ snapshot });
    audioSettingsActions.updateDraft({
      output: {
        ...audioSettingsStore.getState().draft.output,
        current: { ...audioSettingsStore.getState().draft.output.current, bufferMs: 1_200 },
      },
    });

    await expect(audioSettingsActions.apply()).rejects.toThrow("output locked");
    expect(audioSettingsStore.getState().dirtyGroups).toEqual(["output"]);
  });

  it("surfaces STATE_CONFLICT while preserving the local draft", async () => {
    const initial = audioSettingsStore.getState();
    audioSettingsActions.updateDraft({
      output: { current: { ...initial.draft.output.current, bufferMs: 1_200 } },
    });
    const localDraft = clone(audioSettingsStore.getState().draft);

    const remote = await backend.audioGetSettings();
    await backend.audioApplySettings({
      revision: remote.revision,
      draft: { replayGain: { ...remote.replayGain, preampWithRgDb: 1 } },
    });

    const result = await audioSettingsActions.apply();
    const state = audioSettingsStore.getState();
    expect(result).toBeNull();
    expect(state.conflict?.code).toBe(STATE_CONFLICT);
    expect(state.conflict?.actualRevision).toBe(2);
    expect(state.draft.output.current.bufferMs).toBe(localDraft.output.current.bufferMs);
    expect(state.dirtyGroups).toContain("output");
  });

  it("rolls a multi-group draft back to the last authoritative snapshot", () => {
    const original = audioSettingsStore.getState().snapshot;
    const originalDraft = clone(audioSettingsStore.getState().draft);
    audioSettingsActions.updateDraft({
      playback: { activeOrderId: "shuffle" },
      network: {
        ...originalDraft.network,
        entries: originalDraft.network.entries.map((entry) => ({ ...entry, currentValue: 2_000 })),
      },
    });
    expect(audioSettingsStore.getState().dirtyGroups).toEqual(["playback", "network"]);

    audioSettingsActions.rollback();
    expect(audioSettingsStore.getState().draft).toEqual(originalDraft);
    expect(audioSettingsStore.getState().draft.playback.activeOrderId).toBe(original.playback.activeOrderId);
    expect(audioSettingsStore.getState().dirtyGroups).toEqual([]);
  });

  it("rereads and restores the canonical snapshot after an apply readback mismatch", async () => {
    const canonical = clone(audioSettingsStore.getState().snapshot);
    audioSettingsActions.updateDraft({
      output: {
        ...audioSettingsStore.getState().draft.output,
        current: { ...audioSettingsStore.getState().draft.output.current, bufferMs: 1_200 },
      },
    });
    vi.spyOn(backend, "audioApplySettings").mockRejectedValue({
      code: "INTERNAL_ERROR",
      message: "output settings readback did not match the applied values",
      details: { rolledBack: true, degraded: false },
    });
    const reread = vi.spyOn(backend, "audioGetSettings").mockResolvedValue(canonical);

    const result = await audioSettingsActions.apply();
    const state = audioSettingsStore.getState();

    expect(result).toBeNull();
    expect(reread).toHaveBeenCalledOnce();
    expect(state.snapshot).toEqual(canonical);
    expect(state.draft.output.current.bufferMs).toBe(canonical.output.current.bufferMs);
    expect(state.dirtyGroups).toEqual([]);
    expect(state.degraded).toBe(false);
    expect(state.error).toContain("readback");
  });
});
