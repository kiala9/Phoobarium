import { beforeEach, describe, expect, it } from "vitest";
import {
  backend,
  getBrowserAudioSettings,
  normalizeAudioSettingsSnapshot,
  resetBrowserAudioSettings,
  STATE_CONFLICT,
} from "../../src/services/backend";
import {
  audioSettingsActions,
  audioSettingsStore,
  canWriteAudioSettings,
  selectAudioSettingsIsDirty,
} from "../../src/store/audioSettingsStore";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("audio settings browser preview", () => {
  beforeEach(() => {
    resetBrowserAudioSettings();
    audioSettingsActions.reset();
  });

  it("starts with deterministic capabilities and a clean draft", () => {
    const snapshot = getBrowserAudioSettings();
    const state = audioSettingsStore.getState();

    expect(snapshot.revision).toBe(1);
    expect(snapshot.output.devices[0].displayName).toContain("browser preview");
    expect(snapshot.capabilities).toContain("audio.settings.write");
    expect(state.dirtyGroups).toEqual([]);
    expect(selectAudioSettingsIsDirty(state)).toBe(false);
    expect(canWriteAudioSettings(snapshot)).toBe(true);
  });

  it("normalizes the flat Rust snapshot without leaking wire-only fields into the UI", () => {
    const snapshot = normalizeAudioSettingsSnapshot({
      revision: 7,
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
        chain: [{ owner: "owner-1", name: "EQ", data: "AQ==" }],
        presets: [{ index: 0, name: "Flat", chainCount: 1 }],
        selectedPreset: 0,
      },
      replayGain: { sourceMode: 2, processingMode: 1, preampWithoutRg: -1, preampWithRg: 2 },
      playbackOrder: {
        active: 0,
        activeName: "Default",
        activeGuid: "default-guid",
        modes: [{ index: 0, name: "Default", guid: "default-guid" }],
      },
    });

    expect(snapshot.output.current.bufferMs).toBe(250);
    expect(snapshot.output.devices[0].displayName).toBe("USB DAC");
    expect(snapshot.dsp.chain[0].ownerId).toBe("owner-1");
    expect(snapshot.replayGain.sourceMode).toBe("album");
    expect(snapshot.replayGain.preampWithRgDb).toBe(2);
    expect(snapshot.playback.activeOrderId).toBe("default-guid");
  });

  it("tracks group-level edits and applies them with optimistic revisioning", async () => {
    audioSettingsActions.updateDraft({
      replayGain: { preampWithRgDb: 2 },
    });
    expect(audioSettingsStore.getState().dirtyGroups).toEqual(["replayGain"]);

    const applied = await audioSettingsActions.apply();
    expect(applied?.revision).toBe(2);
    expect(audioSettingsStore.getState().dirtyGroups).toEqual([]);
    expect(audioSettingsStore.getState().draft.replayGain.preampWithRgDb).toBe(2);
  });

  it("surfaces STATE_CONFLICT while preserving the local draft", async () => {
    const initial = audioSettingsStore.getState();
    audioSettingsActions.updateDraft({
      output: { current: { ...initial.draft.output.current, bufferMs: 1_200 } },
    });
    const localDraft = clone(audioSettingsStore.getState().draft);

    const remote = await backend.audioGetSettings();
    await backend.audioApplySettings({ revision: remote.revision, draft: remote });

    const result = await audioSettingsActions.apply();
    const state = audioSettingsStore.getState();
    expect(result).toBeNull();
    expect(state.conflict?.code).toBe(STATE_CONFLICT);
    expect(state.conflict?.actualRevision).toBe(2);
    expect(state.draft.output.current.bufferMs).toBe(localDraft.output.current.bufferMs);
    expect(state.dirtyGroups).toContain("output");
  });

  it("rolls a draft back to the last authoritative snapshot", () => {
    const original = audioSettingsStore.getState().snapshot;
    const originalDraft = clone(audioSettingsStore.getState().draft);
    audioSettingsActions.updateDraft({
      playback: { activeOrderId: "shuffle" },
      nativeOnlyOptions: ["componentPreferences", "new-option"],
    });
    expect(audioSettingsStore.getState().dirtyGroups).toEqual(["playback", "nativeOnlyOptions"]);

    audioSettingsActions.rollback();
    expect(audioSettingsStore.getState().draft).toEqual(originalDraft);
    expect(audioSettingsStore.getState().draft.playback.activeOrderId).toBe(original.playback.activeOrderId);
    expect(audioSettingsStore.getState().dirtyGroups).toEqual([]);
  });
});
