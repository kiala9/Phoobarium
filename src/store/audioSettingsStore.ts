import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  AUDIO_SETTINGS_WRITABLE_GROUPS,
  audioCapabilityForSettingsGroup,
  backend,
  cloneAudioSettings,
  getBackendErrorCode,
  getBackendErrorMessage,
  getBrowserAudioSettings,
  isStateConflictError,
  normalizeAudioSettingsSnapshot,
  resetBrowserAudioSettings,
  STATE_CONFLICT,
  type AudioSettingsApplyRequest,
  type AudioSettingsApplyResult,
  type AudioSettingsCapability,
  type AudioSettingsDraft,
  type AudioSettingsEvent,
  type AudioSettingsRestartRequirement,
  type AudioSettingsSnapshot,
  type AudioSettingsWritableGroup,
} from "../services/backend";

export type AudioSettingsGroup = AudioSettingsWritableGroup;

type DeepDraftPatch<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepDraftPatch<T[K]> }
    : T;

export type AudioSettingsDraftPatch = DeepDraftPatch<AudioSettingsDraft>;

export type AudioSettingsConflict = {
  code: typeof STATE_CONFLICT;
  message: string;
  expectedRevision: number | null;
  actualRevision: number | null;
  snapshot: AudioSettingsSnapshot | null;
};

export type AudioSettingsDegradedState = {
  reason: "offline" | "unsupported" | "error";
  message: string;
};

export type AudioSettingsState = {
  snapshot: AudioSettingsSnapshot;
  draft: AudioSettingsDraft;
  dirty: boolean;
  dirtyGroups: AudioSettingsGroup[];
  applying: boolean;
  loading: boolean;
  loaded: boolean;
  conflict: AudioSettingsConflict | null;
  error: string | null;
  degraded: boolean;
  degradedState: AudioSettingsDegradedState | null;
  subscribed: boolean;
  lastApplyResult: AudioSettingsApplyResult | null;
  restartRequired: AudioSettingsRestartRequirement;
};

const SETTINGS_GROUPS: readonly AudioSettingsGroup[] = AUDIO_SETTINGS_WRITABLE_GROUPS;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const toDraft = (snapshot: AudioSettingsSnapshot): AudioSettingsDraft => {
  const {
    schemaVersion: _schemaVersion,
    revision: _revision,
    capabilities: _capabilities,
    groupAccess: _groupAccess,
    components: _components,
    nativePreferences: _nativePreferences,
    ...draft
  } = cloneAudioSettings(snapshot);
  return draft as AudioSettingsDraft;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const deepEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]))
    );
  }
  return false;
};

const mergePatch = <T>(base: T, patch: DeepDraftPatch<T>): T => {
  if (!isRecord(base) || !isRecord(patch)) return clone(patch as T);
  const result: Record<string, unknown> = clone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const current = result[key];
    result[key] = isRecord(current) && isRecord(value) ? mergePatch(current, value) : clone(value);
  }
  return result as T;
};

const dirtyGroupsFor = (
  snapshot: AudioSettingsSnapshot,
  draft: AudioSettingsDraft,
): AudioSettingsGroup[] =>
  SETTINGS_GROUPS.filter((group) => !deepEqual(snapshot[group], draft[group])).slice() as AudioSettingsGroup[];

const capabilityNames = (snapshot: AudioSettingsSnapshot): string[] =>
  Array.isArray(snapshot.capabilities) ? snapshot.capabilities : [];

/** Capability checks are fail-closed: an empty list never grants write access. */
export const hasAudioCapability = (
  snapshot: AudioSettingsSnapshot,
  capability: AudioSettingsCapability,
): boolean => {
  const capabilities = capabilityNames(snapshot);
  if (capabilities.length === 0) return false;
  if (capabilities.includes(capability)) return true;
  if (capability === "audio.settings.read") {
    return capabilities.some(
      (item) => item === "audio.read" || item === "audio.output" || item === "audio.dsp",
    );
  }
  if (capability === "audio.settings.write") {
    return capabilities.includes("audio.write");
  }
  return false;
};

export const canReadAudioSettings = (snapshot: AudioSettingsSnapshot): boolean =>
  hasAudioCapability(snapshot, "audio.settings.read");

export const canWriteAudioSettings = (snapshot: AudioSettingsSnapshot): boolean =>
  hasAudioCapability(snapshot, "audio.settings.write");

export const canReadAudioSettingsGroup = (
  snapshot: AudioSettingsSnapshot,
  group: AudioSettingsGroup | "components",
): boolean =>
  canReadAudioSettings(snapshot) &&
  hasAudioCapability(snapshot, audioCapabilityForSettingsGroup(group)) &&
  snapshot.groupAccess[group]?.read === true;

export const canWriteAudioSettingsGroup = (
  snapshot: AudioSettingsSnapshot,
  group: AudioSettingsGroup,
): boolean =>
  canWriteAudioSettings(snapshot) &&
  hasAudioCapability(snapshot, audioCapabilityForSettingsGroup(group)) &&
  snapshot.groupAccess[group]?.write === true;

const conflictDetails = (error: unknown): Record<string, unknown> => {
  if (!error || typeof error !== "object") return {};
  const value = error as Record<string, unknown>;
  const nested = value.details ?? value.data;
  if (typeof nested === "string") {
    try {
      const parsed = JSON.parse(nested) as unknown;
      if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      // Preserve the outer error when the backend only supplied plain text.
    }
  }
  if (nested && typeof nested === "object") return nested as Record<string, unknown>;
  if (value.error && typeof value.error === "object") return conflictDetails(value.error);
  return value;
};

const conflictFrom = (
  error: unknown,
  fallbackExpectedRevision: number | null,
  fallbackSnapshot: AudioSettingsSnapshot,
): AudioSettingsConflict => {
  const details = conflictDetails(error);
  const snapshot =
    details.snapshot && typeof details.snapshot === "object"
      ? normalizeAudioSettingsSnapshot(details.snapshot)
      : details.settings && typeof details.settings === "object"
        ? normalizeAudioSettingsSnapshot(details.settings)
        : null;
  const expected = details.expectedRevision;
  const actual = details.actualRevision ?? details.currentRevision;
  return {
    code: STATE_CONFLICT,
    message: getBackendErrorMessage(error),
    expectedRevision:
      typeof expected === "number" ? expected : fallbackExpectedRevision,
    actualRevision:
      typeof actual === "number" ? actual : snapshot?.revision ?? fallbackSnapshot.revision,
    snapshot,
  };
};

const initialSnapshot = getBrowserAudioSettings();

export const audioSettingsStore = createStore<AudioSettingsState>(() => ({
  snapshot: initialSnapshot,
  draft: toDraft(initialSnapshot),
  dirty: false,
  dirtyGroups: [],
  applying: false,
  loading: false,
  loaded: false,
  conflict: null,
  error: null,
  degraded: false,
  degradedState: null,
  subscribed: false,
  lastApplyResult: null,
  restartRequired: "none",
}));

let hydration: Promise<void> | null = null;
let unlisten: (() => void) | null = null;
let subscription: Promise<() => void> | null = null;

const applyIncomingSnapshot = (incoming: AudioSettingsSnapshot) => {
  const current = audioSettingsStore.getState();
  if (incoming.revision < current.snapshot.revision) return;
  const incomingSnapshot = cloneAudioSettings(incoming);
  const hasDirty = current.dirtyGroups.length > 0;
  if (!hasDirty) {
    audioSettingsStore.setState({
      snapshot: incomingSnapshot,
      draft: toDraft(incomingSnapshot),
      dirty: false,
      dirtyGroups: [],
      conflict: null,
      error: null,
      degraded: !canReadAudioSettings(incomingSnapshot),
      degradedState: canReadAudioSettings(incomingSnapshot)
        ? null
        : { reason: "unsupported", message: "当前 Bridge 不支持读取音频设置。" },
    });
    return;
  }

  const conflict: AudioSettingsConflict = {
    code: STATE_CONFLICT,
    message: "音频设置已在其他窗口更新，请重新加载或回滚本地修改。",
    expectedRevision: current.snapshot.revision,
    actualRevision: incomingSnapshot.revision,
    snapshot: incomingSnapshot,
  };
  const incomingDirtyGroups = dirtyGroupsFor(incomingSnapshot, current.draft);
  audioSettingsStore.setState({
    snapshot: incomingSnapshot,
    dirty: incomingDirtyGroups.length > 0,
    dirtyGroups: incomingDirtyGroups,
    conflict,
    error: conflict.message,
  });
};

const onAudioSettingsEvent = (payload: AudioSettingsSnapshot | AudioSettingsEvent) => {
  const incoming =
    payload && typeof payload === "object" && "output" in payload && "revision" in payload
      ? (payload as AudioSettingsSnapshot)
      : payload && typeof payload === "object" && "snapshot" in payload
        ? (payload as AudioSettingsEvent).snapshot
        : payload && typeof payload === "object" && "settings" in payload
          ? (payload as AudioSettingsEvent).settings
          : null;
  if (incoming) applyIncomingSnapshot(normalizeAudioSettingsSnapshot(incoming));
};

const setDegraded = (reason: AudioSettingsDegradedState["reason"], error: unknown) => {
  const message = getBackendErrorMessage(error);
  audioSettingsStore.setState({
    applying: false,
    degraded: true,
    degradedState: { reason, message },
    error: message,
  });
};

export const audioSettingsActions = {
  /** Load the authoritative snapshot. Dirty drafts are retained as a conflict. */
  hydrate(force = false): Promise<void> {
    if (hydration && !force) return hydration;
    const hadAuthoritativeSnapshot = audioSettingsStore.getState().loaded;
    audioSettingsStore.setState({ loading: true, error: null });
    hydration = backend
      .audioGetSettings()
      .then((incoming) => {
        const state = audioSettingsStore.getState();
        if (state.dirtyGroups.length > 0 && !force) {
          applyIncomingSnapshot(incoming);
        } else {
          const snapshot = cloneAudioSettings(incoming);
          const readable = canReadAudioSettings(snapshot);
          audioSettingsStore.setState({
            snapshot,
            draft: toDraft(snapshot),
            dirty: false,
            dirtyGroups: [],
            conflict: null,
            error: null,
            loading: false,
            loaded: true,
            degraded: !readable,
            degradedState: readable
              ? null
              : { reason: "unsupported", message: "当前 Bridge 不支持读取音频设置。" },
            lastApplyResult: null,
            restartRequired: "none",
          });
          return;
        }
        audioSettingsStore.setState({ loading: false, loaded: true });
      })
      .catch((error: unknown) => {
        // A failed first read must not promote the deterministic browser
        // preview into an authoritative foobar snapshot. When a refresh fails
        // after a successful read, keep the last known-good snapshot visible.
        audioSettingsStore.setState({
          loading: false,
          loaded: hadAuthoritativeSnapshot,
        });
        const code = getBackendErrorCode(error)?.toUpperCase();
        setDegraded(
          isStateConflictError(error)
            ? "error"
            : code === "UNSUPPORTED" || code === "NOT_FOUND"
              ? "unsupported"
              : "offline",
          error,
        );
      })
      .finally(() => {
        hydration = null;
      });
    return hydration;
  },

  load(force = false) {
    return this.hydrate(force);
  },

  refresh() {
    return this.hydrate(true);
  },

  updateDraft(patch: AudioSettingsDraftPatch) {
    const state = audioSettingsStore.getState();
    const draft = mergePatch(state.draft, patch) as AudioSettingsDraft;
    audioSettingsStore.setState({
      draft,
      dirty: dirtyGroupsFor(state.snapshot, draft).length > 0,
      dirtyGroups: dirtyGroupsFor(state.snapshot, draft),
      conflict: null,
      error: null,
      lastApplyResult: null,
      restartRequired: "none",
    });
  },

  setDraft(next: AudioSettingsDraft | ((draft: AudioSettingsDraft) => AudioSettingsDraft)) {
    const state = audioSettingsStore.getState();
    const draft = typeof next === "function" ? next(clone(state.draft)) : clone(next);
    audioSettingsStore.setState({
      draft,
      dirty: dirtyGroupsFor(state.snapshot, draft).length > 0,
      dirtyGroups: dirtyGroupsFor(state.snapshot, draft),
      conflict: null,
      error: null,
      lastApplyResult: null,
      restartRequired: "none",
    });
  },

  updateGroup(group: AudioSettingsGroup, value: AudioSettingsDraft[AudioSettingsGroup]) {
    this.updateDraft({ [group]: value } as AudioSettingsDraftPatch);
  },

  rollback() {
    const state = audioSettingsStore.getState();
    audioSettingsStore.setState({
      draft: toDraft(state.snapshot),
      dirty: false,
      dirtyGroups: [],
      conflict: null,
      error: null,
      lastApplyResult: null,
      restartRequired: "none",
    });
  },

  apply(): Promise<AudioSettingsApplyResult | null> {
    const state = audioSettingsStore.getState();
    if (state.dirtyGroups.length === 0) return Promise.resolve(state.lastApplyResult);
    if (!canWriteAudioSettings(state.snapshot)) {
      const error = new Error("当前 Bridge 不支持写入音频设置。");
      setDegraded("unsupported", error);
      return Promise.reject(error);
    }
    const blockedGroups = state.dirtyGroups.filter(
      (group) => !canWriteAudioSettingsGroup(state.snapshot, group),
    );
    if (blockedGroups.length > 0) {
      const reasons = blockedGroups.map(
        (group) => state.snapshot.groupAccess[group]?.reason ?? group,
      );
      const error = new Error(`当前 Bridge 不允许写入：${reasons.join("；")}`);
      setDegraded("unsupported", error);
      return Promise.reject(error);
    }

    audioSettingsStore.setState({ applying: true, conflict: null, error: null });
    const changedDraft = Object.fromEntries(
      state.dirtyGroups.map((group) => [group, clone(state.draft[group])]),
    ) as Partial<AudioSettingsDraft>;
    const request: AudioSettingsApplyRequest = {
      revision: state.snapshot.revision,
      // Send only complete groups that changed. The Bridge applies groups in
      // its documented order and leaves all other foobar settings untouched.
      draft: changedDraft,
    };
    return backend
      .audioApplySettings(request)
      .then((result) => {
        const snapshot = cloneAudioSettings(result.settings);
        audioSettingsStore.setState({
          snapshot,
          draft: toDraft(snapshot),
          dirty: false,
          dirtyGroups: [],
          applying: false,
          conflict: null,
          error: null,
          degraded: !canReadAudioSettings(snapshot),
          degradedState: canReadAudioSettings(snapshot)
            ? null
            : { reason: "unsupported", message: "当前 Bridge 不支持读取音频设置。" },
          lastApplyResult: result,
          restartRequired: result.restartRequired,
        });
        return result;
      })
      .catch(async (error: unknown) => {
        audioSettingsStore.setState({ applying: false });
        if (isStateConflictError(error) || getBackendErrorCode(error)?.toUpperCase() === STATE_CONFLICT) {
          let conflictSnapshot = conflictFrom(error, request.revision, audioSettingsStore.getState().snapshot);
          if (!conflictSnapshot.snapshot) {
            try {
              const refreshed = await backend.audioGetSettings();
              conflictSnapshot = { ...conflictSnapshot, snapshot: refreshed, actualRevision: refreshed.revision };
              audioSettingsStore.setState({ snapshot: refreshed });
            } catch {
              // Keep the conflict metadata if a refresh is unavailable.
            }
          }
          const current = audioSettingsStore.getState();
          const remoteSnapshot = conflictSnapshot.snapshot ?? current.snapshot;
          const remoteDirtyGroups = dirtyGroupsFor(remoteSnapshot, current.draft);
          audioSettingsStore.setState({
            snapshot: remoteSnapshot,
            dirty: remoteDirtyGroups.length > 0,
            conflict: conflictSnapshot,
            error: conflictSnapshot.message,
            dirtyGroups: remoteDirtyGroups,
          });
          return null;
        }
        const code = getBackendErrorCode(error)?.toUpperCase();
        const message = getBackendErrorMessage(error);
        try {
          // The Bridge promises atomic rollback, but a failed setter/readback is
          // still followed by a canonical reread. This prevents the UI from
          // keeping a draft that no longer describes either the preimage or the
          // actual foobar state when a component rejected or normalized a value.
          const refreshed = await backend.audioGetSettings();
          const snapshot = cloneAudioSettings(refreshed);
          const details = conflictDetails(error);
          const bridgeDegraded = details.degraded === true;
          const readable = canReadAudioSettings(snapshot);
          const degraded = bridgeDegraded || !readable;
          const reason = code === "UNSUPPORTED" || code === "NOT_FOUND"
            ? "unsupported"
            : "offline";
          audioSettingsStore.setState({
            snapshot,
            draft: toDraft(snapshot),
            dirty: false,
            dirtyGroups: [],
            conflict: null,
            error: message,
            degraded,
            degradedState: degraded ? { reason, message } : null,
            lastApplyResult: null,
            restartRequired: "none",
          });
        } catch {
          setDegraded(code === "UNSUPPORTED" || code === "NOT_FOUND" ? "unsupported" : "offline", error);
        }
        return null;
      });
  },

  subscribe(): Promise<() => void> {
    if (subscription) return subscription;
    subscription = backend
      .onAudioSettings((snapshot) => onAudioSettingsEvent(snapshot))
      .then((stop) => {
        unlisten = stop;
        audioSettingsStore.setState({ subscribed: true });
        return () => {
          stop();
          unlisten = null;
          subscription = null;
          audioSettingsStore.setState({ subscribed: false });
        };
      })
      .catch((error: unknown) => {
        subscription = null;
        setDegraded("offline", error);
        return () => undefined;
      });
    return subscription;
  },

  startListening() {
    return this.subscribe();
  },

  async unsubscribe() {
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
    subscription = null;
    audioSettingsStore.setState({ subscribed: false });
  },

  stopListening() {
    return this.unsubscribe();
  },

  reset() {
    resetBrowserAudioSettings();
    const snapshot = getBrowserAudioSettings();
    hydration = null;
    audioSettingsStore.setState({
      snapshot,
      draft: toDraft(snapshot),
      dirty: false,
      dirtyGroups: [],
      applying: false,
      loading: false,
      loaded: false,
      conflict: null,
      error: null,
      degraded: false,
      degradedState: null,
      lastApplyResult: null,
      restartRequired: "none",
    });
  },
};

export const selectAudioSettingsSnapshot = (state: AudioSettingsState) => state.snapshot;
export const selectAudioSettingsDraft = (state: AudioSettingsState) => state.draft;
export const selectAudioSettingsCapabilities = (state: AudioSettingsState) => state.snapshot.capabilities;
export const selectAudioSettingsDirtyGroups = (state: AudioSettingsState) => state.dirtyGroups;
export const selectAudioSettingsIsDirty = (state: AudioSettingsState) => state.dirtyGroups.length > 0;
export const selectAudioSettingsConflict = (state: AudioSettingsState) => state.conflict;
export const selectAudioSettingsDegraded = (state: AudioSettingsState) => state.degraded;
export const selectAudioSettingsCanApply = (state: AudioSettingsState) =>
  !state.applying &&
  state.dirtyGroups.length > 0 &&
  state.dirtyGroups.every((group) => canWriteAudioSettingsGroup(state.snapshot, group));

export function useAudioSettingsStore<T>(selector: (state: AudioSettingsState) => T): T {
  return useStore(audioSettingsStore, selector);
}
