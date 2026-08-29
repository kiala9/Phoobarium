import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/ui/Icon";
import { Select } from "../components/ui/MenuSurface";
import {
  backend,
  describeBackendError,
  type AdvancedSetting,
  type AdvancedSettingValue,
  type AppBootstrap,
  type AudioDspChainEntry,
  type AudioNativePreferencePage,
  type AudioNetworkProxyMode,
  type AudioReplayGainProcessingMode,
  type AudioReplayGainSourceMode,
  type AudioSettingsEntryGroup,
  type AudioSettingsRestartRequirement,
  type AudioSettingsWritableGroup,
  type BackendStatus,
  type BridgeStatus,
  type EqualizerPreset,
  type NativePreferencesPage,
} from "../services/backend";
import {
  audioSettingsActions,
  canReadAudioSettingsGroup,
  canWriteAudioSettingsGroup,
  selectAudioSettingsCanApply,
  useAudioSettingsStore,
  type AudioSettingsDraftPatch,
} from "../store/audioSettingsStore";
import "./AudioEnginePage.pass.css";

type AudioTab =
  | "overview"
  | "output"
  | "dsp"
  | "replaygain"
  | "playback"
  | "decoding"
  | "network"
  | "advanced"
  | "components";
type FadingEvent = "pauseStop" | "seek" | "manualTrackChange";
type SelectOption = string | { value: string; label: string };

const tabs: Array<{
  id: AudioTab;
  label: string;
  icon: "settings" | "volume" | "music" | "queue" | "playlist";
}> = [
  { id: "overview", label: "概览", icon: "settings" },
  { id: "output", label: "输出", icon: "volume" },
  { id: "dsp", label: "DSP", icon: "music" },
  { id: "replaygain", label: "ReplayGain", icon: "volume" },
  { id: "playback", label: "播放与缓冲", icon: "queue" },
  { id: "decoding", label: "解码", icon: "music" },
  { id: "network", label: "网络", icon: "settings" },
  { id: "advanced", label: "Advanced", icon: "settings" },
  { id: "components", label: "组件", icon: "playlist" },
];

const stateLabel: Record<BackendStatus["state"], string> = {
  uninstalled: "未安装",
  installing: "安装中",
  stopped: "已停止",
  starting: "启动中",
  ready: "READY",
  degraded: "DEGRADED",
  updating: "更新中",
};

const restartLabel: Record<AudioSettingsRestartRequirement, string> = {
  none: "立即生效",
  playback: "需要重启播放",
  backend: "需要重启后端",
};

const eqFrequencies = [
  "55", "77", "110", "156", "220", "311", "440", "622", "880",
  "1.2k", "1.8k", "2.5k", "3.5k", "5k", "7k", "10k", "14k", "20k",
];

function Toggle({
  checked,
  label,
  onChange,
  disabled = false,
}: {
  checked: boolean;
  label: string;
  onChange?: (checked: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="audio-toggle">
      <span>{label}</span>
      <input
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange?.(event.target.checked)}
        type="checkbox"
      />
      <i />
    </label>
  );
}

function SelectField({
  disabled = false,
  label,
  value,
  options,
  onChange,
}: {
  disabled?: boolean;
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
}) {
  const normalized = options.map((option) =>
    typeof option === "string" ? { value: option, label: option } : option,
  );
  return (
    <div className="audio-field">
      <span>{label}</span>
      <Select
        ariaLabel={label}
        disabled={disabled}
        onChange={onChange}
        options={normalized}
        value={value}
      />
    </div>
  );
}

function supportedOptionValues(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .filter((item): item is string | number => typeof item === "string" || typeof item === "number")
        .map(String)
    : [];
}

function isSupported(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value && typeof value === "object" && Object.keys(value).length > 0);
}

function unsupportedReason(value: unknown, fallback: string): string {
  if (value && typeof value === "object" && "reason" in value && typeof value.reason === "string") {
    return value.reason;
  }
  return fallback;
}

export type AdvancedSettingRow = { setting: AdvancedSetting; depth: number };

/** Produce a deterministic parent-first tree and keep orphan/cyclic nodes visible. */
export function buildAdvancedSettingRows(entries: AdvancedSetting[]): AdvancedSettingRow[] {
  const byGuid = new Map(entries.map((entry) => [entry.guid, entry]));
  const children = new Map<string, AdvancedSetting[]>();
  const roots: AdvancedSetting[] = [];
  const compare = (left: AdvancedSetting, right: AdvancedSetting) =>
    left.path.join("\u001f").localeCompare(right.path.join("\u001f")) ||
    left.name.localeCompare(right.name) ||
    left.guid.localeCompare(right.guid);

  for (const entry of entries) {
    if (!entry.parentGuid || !byGuid.has(entry.parentGuid)) {
      roots.push(entry);
      continue;
    }
    children.set(entry.parentGuid, [...(children.get(entry.parentGuid) ?? []), entry]);
  }

  const rows: AdvancedSettingRow[] = [];
  const visited = new Set<string>();
  const visit = (entry: AdvancedSetting, depth: number) => {
    if (visited.has(entry.guid)) return;
    visited.add(entry.guid);
    rows.push({ setting: entry, depth });
    for (const child of [...(children.get(entry.guid) ?? [])].sort(compare)) visit(child, depth + 1);
  };
  for (const root of roots.sort(compare)) visit(root, 0);
  for (const entry of [...entries].sort(compare)) visit(entry, 0);
  return rows;
}

function formatSettingValue(value: AdvancedSettingValue): string {
  if (typeof value === "boolean") return value ? "true" : "false";
  return String(value);
}

function AdvancedSettingsEditor({
  entries,
  canWrite,
  accessReason,
  onChange,
  onOpenNative,
  searchable = false,
}: {
  entries: AdvancedSetting[];
  canWrite: boolean;
  accessReason?: string;
  onChange: (guid: string, value: AdvancedSettingValue) => void;
  onOpenNative: () => void;
  searchable?: boolean;
}) {
  const [query, setQuery] = useState("");
  const rows = useMemo(() => {
    const all = buildAdvancedSettingRows(entries);
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return all;
    return all.filter(({ setting }) =>
      `${setting.name} ${setting.path.join(" ")} ${setting.guid}`.toLocaleLowerCase().includes(needle),
    );
  }, [entries, query]);
  if (entries.length === 0) {
    return (
      <div className="audio-group-empty">
        <span>Bridge 未返回这一组的可验证设置。</span>
        <button className="secondary-button" onClick={onOpenNative}>打开 foobar 原生设置</button>
      </div>
    );
  }

  return (
    <div className="audio-parameter-panel">
      {searchable && (
        <label className="audio-settings-search">
          <Icon name="search" size={15} />
          <input
            aria-label="筛选 Advanced 设置"
            onChange={(event) => setQuery(event.target.value)}
            placeholder="筛选设置…"
            type="search"
            value={query}
          />
        </label>
      )}
      <div className="audio-parameter-list">
      {rows.map(({ setting, depth }) => {
        const editable = canWrite && setting.validated && setting.writable;
        const allowed = setting.constraints?.allowed ?? [];
        const allowedIndex = allowed.findIndex((value) => Object.is(value, setting.currentValue));
        return (
          <div
            className={`audio-parameter-row${editable ? " is-editable" : " is-readonly"}`}
            data-testid={`advanced-setting-${setting.guid}`}
            key={setting.guid}
          >
            <div
              className="audio-parameter-row__identity"
              style={{ paddingInlineStart: `${depth * 16}px` }}
            >
              <b>{setting.name}</b>
              <span>{setting.path.join(" / ") || "未声明路径"}</span>
            </div>
            <div className="audio-parameter-row__control">
                {setting.type === "boolean" ? (
                  <Toggle
                    checked={Boolean(setting.currentValue)}
                    disabled={!editable}
                    label={`设置 ${setting.name}`}
                    onChange={(checked) => onChange(setting.guid, checked)}
                  />
                ) : allowed.length > 0 ? (
                  <Select
                    ariaLabel={setting.name}
                    disabled={!editable}
                    onChange={(index) => {
                      const next = allowed[Number(index)];
                      if (next !== undefined) onChange(setting.guid, next);
                    }}
                    options={allowed.map((value, index) => ({
                      value: String(index),
                      label: formatSettingValue(value),
                    }))}
                    value={String(Math.max(0, allowedIndex))}
                  />
                ) : (
                  <input
                    aria-label={setting.name}
                    disabled={!editable}
                    max={setting.type === "integer" ? setting.constraints?.max : undefined}
                    min={setting.type === "integer" ? setting.constraints?.min : undefined}
                    onChange={(event) => onChange(
                      setting.guid,
                      setting.type === "integer" ? Number(event.target.value) : event.target.value,
                    )}
                    step={setting.type === "integer" ? 1 : undefined}
                    type={setting.type === "integer" ? "number" : "text"}
                    value={formatSettingValue(setting.currentValue)}
                  />
                )}
            </div>
            <div className="audio-parameter-row__status">
              <span>默认 {formatSettingValue(setting.defaultValue)} · {restartLabel[setting.restartRequired]}</span>
              {editable ? (
                <button
                  className="audio-native-link"
                  disabled={Object.is(setting.currentValue, setting.defaultValue)}
                  onClick={() => onChange(setting.guid, setting.defaultValue)}
                >恢复默认</button>
              ) : (
                <button className="audio-native-link" onClick={onOpenNative}>原生设置</button>
              )}
            </div>
            <details className="audio-parameter-row__diagnostics">
              <summary>{editable ? "诊断信息" : !setting.validated ? "未通过写入验证" : !setting.writable ? "版本或 Bridge 标记为只读" : accessReason ?? "当前组不可写"}</summary>
              <dl>
                <div><dt>GUID</dt><dd>{setting.guid}</dd></div>
                <div><dt>父级</dt><dd>{setting.parentGuid ?? "root"}</dd></div>
                <div><dt>类型</dt><dd>{setting.type}</dd></div>
                <div><dt>验证</dt><dd>{setting.validated ? "validated" : "unvalidated"}</dd></div>
              </dl>
            </details>
          </div>
        );
      })}
      {rows.length === 0 && <div className="audio-group-empty"><span>没有匹配的设置。</span></div>}
      </div>
    </div>
  );
}

function GroupUnavailable({ reason, onOpenNative }: { reason: string; onOpenNative: () => void }) {
  return (
    <div className="audio-group-empty">
      <span>{reason}</span>
      <button className="secondary-button" onClick={onOpenNative}>打开 foobar 原生设置</button>
    </div>
  );
}

function equalizerBands(entry: AudioDspChainEntry): number[] {
  const source = entry.params?.eqBands ?? entry.equalizerBands ?? [];
  return Array.from({ length: 18 }, (_, index) => {
    const value = source[index];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  });
}

function isEqualizer(entry: Pick<AudioDspChainEntry, "type" | "name">): boolean {
  return entry.type?.toLocaleLowerCase().includes("equalizer") === true || /equalizer|均衡器/i.test(entry.name);
}

const normalizePreferenceLabel = (value: string) =>
  value.toLocaleLowerCase().replace(/\\/g, "/").replace(/\s*\/\s*/g, "/").trim();

/** Resolve an enumerated foobar Preferences page without hard-coding its GUID. */
export function findNativePreferencePage(
  pages: AudioNativePreferencePage[],
  ...candidates: string[]
): AudioNativePreferencePage | undefined {
  const needles = candidates.map(normalizePreferenceLabel);
  const exact = pages.find((page) => {
    const path = normalizePreferenceLabel(page.path.join("/"));
    const name = normalizePreferenceLabel(page.name);
    return needles.includes(path) || needles.includes(name);
  });
  if (exact) return exact;
  return pages.find((page) => {
    const path = normalizePreferenceLabel(page.path.join("/"));
    return needles.some((needle) => path.endsWith(`/${needle}`));
  });
}

export function AudioEnginePage() {
  const [tab, setTab] = useState<AudioTab>("overview");
  const [selectedFadingEvent, setSelectedFadingEvent] = useState<FadingEvent>("pauseStop");
  const [bootstrap, setBootstrap] = useState<AppBootstrap | null>(null);
  const [bridge, setBridge] = useState<BridgeStatus | null>(null);
  const [backendStatus, setBackendStatus] = useState<BackendStatus | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [localEqPresets, setLocalEqPresets] = useState<EqualizerPreset[]>([]);
  const [localEqPreset, setLocalEqPreset] = useState("0");
  const [importingEq, setImportingEq] = useState(false);
  const noticeTimer = useRef<number | null>(null);
  const nativePreferencesOpened = useRef(false);

  const settings = useAudioSettingsStore((state) => state.snapshot);
  const draft = useAudioSettingsStore((state) => state.draft);
  const dirtyGroups = useAudioSettingsStore((state) => state.dirtyGroups);
  const applying = useAudioSettingsStore((state) => state.applying);
  const loading = useAudioSettingsStore((state) => state.loading);
  const loaded = useAudioSettingsStore((state) => state.loaded);
  const conflict = useAudioSettingsStore((state) => state.conflict);
  const settingsError = useAudioSettingsStore((state) => state.error);
  const degraded = useAudioSettingsStore((state) => state.degraded);
  const degradedState = useAudioSettingsStore((state) => state.degradedState);
  const canApply = useAudioSettingsStore(selectAudioSettingsCanApply);
  const lastApplyResult = useAudioSettingsStore((state) => state.lastApplyResult);

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      try {
        const [nextBootstrap, nextBridge, nextStatus] = await Promise.all([
          backend.getAppBootstrap(),
          backend.getBridgeStatus(),
          backend.backendGetStatus(),
        ]);
        if (!active) return;
        setBootstrap(nextBootstrap);
        setBridge(nextBridge);
        setBackendStatus(nextStatus);
      } catch (error) {
        if (active) setNotice(`无法读取 Bridge 状态：${describeBackendError(error)}`);
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 4_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const onFocus = () => {
      if (!nativePreferencesOpened.current) return;
      nativePreferencesOpened.current = false;
      void Promise.allSettled([backend.hideNativeUi(), audioSettingsActions.refresh()]);
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    };
  }, []);

  useEffect(() => {
    const showOverview = () => setTab("overview");
    window.addEventListener("phoobarium:audio-overview", showOverview);
    return () => window.removeEventListener("phoobarium:audio-overview", showOverview);
  }, []);

  useEffect(() => {
    let active = true;
    void audioSettingsActions.hydrate().catch(() => undefined);
    void audioSettingsActions.subscribe().then((stop) => {
      if (!active) stop();
    });
    return () => {
      active = false;
      void audioSettingsActions.unsubscribe();
    };
  }, []);

  useEffect(() => {
    let active = true;
    void backend.equalizerListPresets().then((presets) => {
      if (active) setLocalEqPresets(presets);
    }).catch((error) => {
      if (active) setNotice(`无法读取本地均衡器预设：${describeBackendError(error)}`);
    });
    return () => {
      active = false;
    };
  }, []);

  const status = backendStatus?.state ?? "stopped";
  const bridgeVersion = bridge?.protocolVersion ? `Bridge v${bridge.protocolVersion}` : "Bridge 字段待提供";
  const foobarVersion = bridge?.foobarVersion ?? backendStatus?.version ?? "foobar 版本待提供";
  const hasAuthoritativeSettings = loaded && !loading;
  const canWriteGroup = (group: AudioSettingsWritableGroup) =>
    hasAuthoritativeSettings && !degraded && canWriteAudioSettingsGroup(settings, group);
  const canReadGroup = (group: AudioSettingsWritableGroup | "components") =>
    hasAuthoritativeSettings && canReadAudioSettingsGroup(settings, group);
  const groupReason = (group: AudioSettingsWritableGroup | "components") =>
    settings.groupAccess[group]?.reason ?? `Bridge 未声明 ${group} 分组能力。`;
  const nativeOutput = findNativePreferencePage(settings.nativePreferences, "Playback/Output", "Output");
  const nativeOutputDevices = findNativePreferencePage(settings.nativePreferences, "Playback/Output/Devices", "Devices");
  const nativeDsp = findNativePreferencePage(settings.nativePreferences, "Playback/DSP Manager", "DSP Manager");
  const nativePlayback = findNativePreferencePage(settings.nativePreferences, "Playback");
  const nativeDecoding = findNativePreferencePage(settings.nativePreferences, "Playback/Decoding", "Decoding");
  const nativeNetworking = findNativePreferencePage(settings.nativePreferences, "Networking");
  const nativeSavedPasswords = findNativePreferencePage(settings.nativePreferences, "Networking/Saved Passwords", "Saved Passwords");
  const nativeRemoteControl = findNativePreferencePage(settings.nativePreferences, "Networking/UPnP/Remote Control", "Remote Control");
  const nativeStreaming = findNativePreferencePage(settings.nativePreferences, "Networking/UPnP/Streaming to Devices", "Streaming to Devices");
  const nativeAdvanced = findNativePreferencePage(settings.nativePreferences, "Advanced");
  const nativeComponents = findNativePreferencePage(settings.nativePreferences, "Components");

  const devices = useMemo(
    () => draft.output.devices.length > 0 ? draft.output.devices : settings.output.devices,
    [draft.output.devices, settings.output.devices],
  );
  const currentOutput = draft.output.current;
  const selectedDeviceRecord = devices.find(
    (device) => device.outputId === currentOutput.outputId && device.deviceId === currentOutput.deviceId,
  ) ?? devices[0];
  const selectedDevice = selectedDeviceRecord
    ? `${selectedDeviceRecord.outputId}::${selectedDeviceRecord.deviceId}`
    : "";
  const selectedMode = selectedDeviceRecord?.mode
    ? String(selectedDeviceRecord.mode)
    : currentOutput.mode
      ? String(currentOutput.mode)
      : "";
  const selectedFormat = String(currentOutput.format ?? currentOutput.bitDepth ?? "32-bit float");
  const bufferValue = Number(currentOutput.bufferMs ?? 1_000);
  const modeOptions = supportedOptionValues(draft.output.supports.modes);
  const bitDepthOptions = supportedOptionValues(draft.output.supports.bitDepth);
  const ditherOptions = supportedOptionValues(draft.output.supports.dither);
  const supportsBuffer = isSupported(draft.output.supports.buffer);
  const supportsBitDepth = bitDepthOptions.length > 0 || isSupported(draft.output.supports.bitDepth);
  const supportsDither = ditherOptions.length > 0 || isSupported(draft.output.supports.dither);
  const supportsFades = isSupported(draft.output.supports.fades);
  const fadingTimings = draft.output.fadingTimings;
  const fadingRows: Array<{ id: FadingEvent; label: string }> = [
    { id: "pauseStop", label: "暂停与停止" },
    { id: "seek", label: "Seek" },
    { id: "manualTrackChange", label: "手动切歌" },
  ];
  const activeFadingPair = fadingTimings[selectedFadingEvent];
  const fadeMinimum = fadingTimings.constraints.minMs;
  const fadeMaximum = fadingTimings.constraints.maxMs;
  const fadeStep = fadingTimings.constraints.stepMs;
  const fadingDisabled = !canWriteGroup("output") || !fadingTimings.supported;

  const updateOutput = (patch: Partial<typeof currentOutput>) => {
    audioSettingsActions.updateDraft({
      output: { ...draft.output, current: { ...currentOutput, ...patch } },
    });
  };

  const updateFadingDuration = (
    event: FadingEvent,
    field: "fadeInMs" | "fadeOutMs",
    value: number,
  ) => {
    const timings = draft.output.fadingTimings;
    audioSettingsActions.updateDraft({
      output: {
        ...draft.output,
        fadingTimings: {
          ...timings,
          [event]: { ...timings[event], [field]: value },
        },
      },
    });
  };

  const setDspChain = (chain: AudioDspChainEntry[]) => {
    audioSettingsActions.updateDraft({ dsp: { ...draft.dsp, chain, loadPreset: null } });
  };

  const updateDspEntry = (index: number, patch: Partial<AudioDspChainEntry>) => {
    setDspChain(draft.dsp.chain.map((entry, entryIndex) =>
      entryIndex === index ? { ...entry, ...patch } : entry,
    ));
  };

  const moveDspEntry = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= draft.dsp.chain.length) return;
    const chain = [...draft.dsp.chain];
    [chain[index], chain[target]] = [chain[target], chain[index]];
    setDspChain(chain);
  };

  const addDspEntry = (available: (typeof draft.dsp.available)[number]) => {
    if (!available) return;
    const next: AudioDspChainEntry = {
      instanceId: "",
      ownerId: available.ownerId,
      name: available.name,
      configurable: available.configurable,
      enabled: true,
      type: available.type,
      ...(isEqualizer(available) ? { params: { eqBands: Array.from({ length: 18 }, () => 0) } } : {}),
    };
    setDspChain([...draft.dsp.chain, next]);
  };

  const updateEqBand = (entryIndex: number, bandIndex: number, value: number) => {
    const entry = draft.dsp.chain[entryIndex];
    if (!entry) return;
    const bands = equalizerBands(entry);
    bands[bandIndex] = value;
    updateDspEntry(entryIndex, {
      params: { ...(entry.params ?? {}), eqBands: bands },
      ...(Array.isArray(entry.equalizerBands) ? { equalizerBands: bands } : {}),
    });
  };

  const applyLocalEqPreset = () => {
    const preset = localEqPresets[Number(localEqPreset)];
    if (!preset || preset.bands.length !== 18 || !canWriteGroup("dsp")) return;
    const bands = preset.bands.map((value) => Math.max(-20, Math.min(20, Math.round(value))));
    const index = draft.dsp.chain.findIndex(isEqualizer);
    if (index >= 0) {
      const entry = draft.dsp.chain[index];
      updateDspEntry(index, {
        params: { ...(entry.params ?? {}), eqBands: bands },
        equalizerBands: bands,
      });
    } else {
      const available = draft.dsp.available.find((entry) => entry.configurable && isEqualizer(entry));
      if (!available) {
        setNotice("当前 Bridge 没有返回可添加的官方 Equalizer。");
        return;
      }
      setDspChain([...draft.dsp.chain, {
        instanceId: "",
        ownerId: available.ownerId,
        name: available.name,
        configurable: true,
        enabled: true,
        type: available.type ?? "equalizer18",
        params: { eqBands: bands },
        equalizerBands: bands,
      }]);
    }
    setNotice(`已载入本地预设“${preset.name}”，点击应用后写入 foobar。`);
  };

  const importFoobakaEqPresets = () => {
    setImportingEq(true);
    void backend.equalizerImportFoobakaPresets().then((report) => {
      setLocalEqPresets(report.presets);
      setLocalEqPreset("0");
      setNotice(`Foobaka 均衡器预设：新增 ${report.importedCount}，已存在 ${report.unchangedCount}，共 ${report.presets.length}。`);
    }).catch((error) => {
      setNotice(`无法导入 Foobaka 预设：${describeBackendError(error)}`);
    }).finally(() => setImportingEq(false));
  };

  const updateReplayGain = (patch: Partial<typeof draft.replayGain>) => {
    audioSettingsActions.updateDraft({ replayGain: { ...draft.replayGain, ...patch } });
  };

  const updateNetworkProxyMode = (mode: AudioNetworkProxyMode) => {
    audioSettingsActions.updateDraft({
      network: {
        ...draft.network,
        proxy: { ...draft.network.proxy, mode },
      },
    });
  };

  const updateRadioSongTitles = (enabled: boolean) => {
    audioSettingsActions.updateDraft({
      network: {
        ...draft.network,
        radioSongTitles: { ...draft.network.radioSongTitles, enabled },
      },
    });
  };

  const updateAdvancedEntry = (
    group: "playback" | "buffering" | "decoding" | "network" | "advanced",
    guid: string,
    currentValue: AdvancedSettingValue,
  ) => {
    if (group === "playback") {
      const entries = (draft.playback.entries ?? []).map((entry) =>
        entry.guid === guid ? { ...entry, currentValue } : entry,
      );
      audioSettingsActions.updateDraft({ playback: { ...draft.playback, entries } });
      return;
    }
    const current = draft[group] as AudioSettingsEntryGroup;
    const next = {
      ...current,
      entries: current.entries.map((entry) => entry.guid === guid ? { ...entry, currentValue } : entry),
    };
    audioSettingsActions.updateDraft({ [group]: next } as AudioSettingsDraftPatch);
  };

  const apply = () => {
    void audioSettingsActions.apply().then((result) => {
      if (!result) {
        setNotice("音频设置未应用，请检查 Bridge 能力或冲突提示。");
        return;
      }
      const groups = result.appliedGroups.length > 0 ? result.appliedGroups.join("、") : "无变更组";
      setNotice(`已应用：${groups}。${restartLabel[result.restartRequired]}。`);
      if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
      noticeTimer.current = window.setTimeout(() => setNotice(null), 3_000);
    }).catch((error) => setNotice(describeBackendError(error)));
  };

  const nativePageForTab = (value: AudioTab): NativePreferencesPage | undefined =>
    value === "dsp"
      ? "dsp"
      : value === "playback"
        ? "playback"
        : value === "components"
          ? "components"
          : value === "decoding"
            ? "decoding"
            : value === "advanced"
              ? "advanced"
              : value === "output"
            ? "output"
            : value === "replaygain"
              ? "playback"
            : undefined;

  const nativePreferenceForTab = (value: AudioTab): AudioNativePreferencePage | undefined =>
    value === "output"
      ? nativeOutput
      : value === "dsp"
        ? nativeDsp
        : value === "replaygain" || value === "playback"
          ? nativePlayback
          : value === "decoding"
            ? nativeDecoding
            : value === "network"
              ? nativeNetworking
              : value === "advanced"
                ? nativeAdvanced
                : value === "components"
                  ? nativeComponents
                  : undefined;

  const openNativeSettings = (
    page: NativePreferencesPage | undefined = nativePageForTab(tab),
    preference: AudioNativePreferencePage | undefined = nativePreferenceForTab(tab),
  ) => {
    if (!page && !preference) {
      setNotice("Bridge 没有返回这一页的可见 Preferences 目录；请先刷新设置状态。");
      return;
    }
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    setNotice("正在打开 foobar 原生设置…");
    void backend.audioOpenNativePreferences(page, preference?.guid).then((result) => {
      nativePreferencesOpened.current = result.opened;
      setNotice(result.opened ? "已打开 foobar 原生设置。" : result.message ?? "未能打开 foobar 原生设置。");
      if (result.opened) noticeTimer.current = window.setTimeout(() => setNotice(null), 2_000);
    }).catch((error) => setNotice(`无法打开原生设置：${describeBackendError(error)}`));
  };

  const sectionOutput = (
    <section className="audio-section" id="audio-output">
      <div className="audio-section__heading">
        <div><span className="eyebrow">OUTPUT</span><h2>输出</h2></div>
        <small>{canWriteGroup("output") ? "可写" : "只读 / 原生回退"}</small>
      </div>
      {!canReadGroup("output") ? (
        <GroupUnavailable reason={groupReason("output")} onOpenNative={() => openNativeSettings("output", nativeOutput)} />
      ) : (
        <>
          <div className="audio-fields audio-fields--two">
            <SelectField
              disabled={!canWriteGroup("output")}
              label="输出设备"
              onChange={(value) => {
                const [outputId, ...deviceParts] = value.split("::");
                const deviceId = deviceParts.join("::");
                updateOutput({ outputId, deviceId: deviceId || null });
              }}
              options={devices.length > 0
                ? devices.map((device) => ({
                    value: `${device.outputId}::${device.deviceId}`,
                    label: device.mode
                      ? `${device.displayName} · ${String(device.mode)}`
                      : device.displayName,
                  }))
                : [{ value: "", label: "设备字段待提供" }]}
              value={selectedDevice}
            />
            {modeOptions.length > 0 && selectedMode && (
              <SelectField
                disabled={!canWriteGroup("output")}
                label="输出模式"
                onChange={(value) => updateOutput({ mode: value })}
                options={modeOptions}
                value={selectedMode}
              />
            )}
            {modeOptions.length === 0 && selectedMode && (
              <SelectField
                disabled
                label="输出模式 / 模块"
                onChange={() => undefined}
                options={[{ value: selectedMode, label: selectedMode }]}
                value={selectedMode}
              />
            )}
          </div>
          {supportsBuffer && (
            <label className="audio-range-field">
              <span>缓冲长度</span>
              <input
                disabled={!canWriteGroup("output")}
                max={typeof draft.output.supports.buffer === "object" && draft.output.supports.buffer !== null && "maxMs" in draft.output.supports.buffer ? Number(draft.output.supports.buffer.maxMs) : 30_000}
                min={typeof draft.output.supports.buffer === "object" && draft.output.supports.buffer !== null && "minMs" in draft.output.supports.buffer ? Number(draft.output.supports.buffer.minMs) : 50}
                onChange={(event) => updateOutput({ bufferMs: Number(event.target.value) })}
                step={typeof draft.output.supports.buffer === "object" && draft.output.supports.buffer !== null && "stepMs" in draft.output.supports.buffer ? Number(draft.output.supports.buffer.stepMs) : 10}
                type="range"
                value={bufferValue}
              />
              <output>{bufferValue} ms</output>
            </label>
          )}
          {supportsBitDepth && (
            <SelectField
              disabled={!canWriteGroup("output")}
              label="位深"
              onChange={(value) => {
                const numeric = Number(value);
                updateOutput({ bitDepth: Number.isFinite(numeric) ? numeric : value });
              }}
              options={bitDepthOptions.length > 0 ? bitDepthOptions : [String(currentOutput.bitDepth)]}
              value={selectedFormat}
            />
          )}
          {ditherOptions.length > 0 && typeof currentOutput.dither === "string" && (
            <SelectField
              disabled={!canWriteGroup("output")}
              label="抖动"
              onChange={(value) => updateOutput({ dither: value })}
              options={ditherOptions}
              value={String(currentOutput.dither)}
            />
          )}
          {supportsDither && (ditherOptions.length === 0 || typeof currentOutput.dither !== "string") && (
            <Toggle
              checked={Boolean(currentOutput.dither)}
              disabled={!canWriteGroup("output")}
              label="抖动"
              onChange={(checked) => updateOutput({ dither: checked })}
            />
          )}
          {supportsFades && (
            <div className="audio-settings-block">
              <div className="audio-settings-block__heading">
                <div><h3>平滑过渡</h3><p>对应 foobar Output 页的 Fading 总开关。</p></div>
                <Toggle
                  checked={Boolean(currentOutput.fades)}
                  disabled={!canWriteGroup("output")}
                  label="启用平滑 seek、暂停和音量变化"
                  onChange={(checked) => updateOutput({ fades: checked })}
                />
              </div>
              {fadingTimings.supported ? (
                <>
                  <div className="fading-table" role="table" aria-label="Fading 事件时长">
                    <div className="fading-table__header" role="row">
                      <span role="columnheader">事件</span>
                      <span role="columnheader">Fade in</span>
                      <span role="columnheader">Fade out</span>
                    </div>
                    {fadingRows.map((row) => {
                      const pair = fadingTimings[row.id];
                      return (
                        <div
                          aria-selected={selectedFadingEvent === row.id}
                          className={`fading-table__row${selectedFadingEvent === row.id ? " is-selected" : ""}`}
                          key={row.id}
                          onClick={() => setSelectedFadingEvent(row.id)}
                          role="row"
                        >
                          <button onClick={() => setSelectedFadingEvent(row.id)} role="rowheader">{row.label}</button>
                          {(["fadeInMs", "fadeOutMs"] as const).map((field) => (
                            <label key={field} role="cell">
                              <input
                                aria-label={`${row.label} ${field === "fadeInMs" ? "Fade in" : "Fade out"}`}
                                disabled={fadingDisabled}
                                max={fadeMaximum}
                                min={fadeMinimum}
                                onChange={(event) => {
                                  const value = Number(event.target.value);
                                  if (Number.isFinite(value)) updateFadingDuration(row.id, field, value);
                                }}
                                onClick={(event) => event.stopPropagation()}
                                step={fadeStep}
                                type="number"
                                value={pair[field]}
                              />
                              <span>ms</span>
                            </label>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                  <div className="fading-sliders">
                    {(["fadeInMs", "fadeOutMs"] as const).map((field) => (
                      <label key={field}>
                        <span>{field === "fadeInMs" ? "Fade in" : "Fade out"}</span>
                        <input
                          disabled={fadingDisabled}
                          max={fadeMaximum}
                          min={fadeMinimum}
                          onChange={(event) => updateFadingDuration(selectedFadingEvent, field, Number(event.target.value))}
                          step={fadeStep}
                          type="range"
                          value={activeFadingPair[field]}
                        />
                        <output>{activeFadingPair[field]} ms</output>
                      </label>
                    ))}
                  </div>
                  <p className="audio-field-note">2.25.10 固定白名单；六项均通过 configStore 回读并参与整组回滚。</p>
                </>
              ) : (
                <div className="audio-coverage-row is-partial">
                  <span>事件时长与 Fade 曲线</span>
                  <span>{fadingTimings.reason ?? "当前 foobar 版本不在受控白名单内"}</span>
                  <button className="audio-native-link" onClick={() => openNativeSettings("output", nativeOutput)}>打开 Output</button>
                </div>
              )}
            </div>
          )}
          <div className="audio-coverage-row is-native">
            <span>逐设备 DSP 与位深覆盖</span>
            <span>{unsupportedReason(draft.output.deviceOverrides, "SDK 仅允许读取/写入当前全局输出配置")}</span>
            <button className="audio-native-link" onClick={() => openNativeSettings("output", nativeOutputDevices ?? nativeOutput)}>打开 Devices</button>
          </div>
          <p className="audio-field-note">
            {settings.groupAccess.output?.reason ?? "仅把 SDK 完整暴露且可回读验证的字段算作已迁移；未声明项不作猜测。"}
          </p>
        </>
      )}
    </section>
  );

  const sectionDsp = (
    <section className="audio-section" id="audio-dsp">
      <div className="audio-section__heading">
        <div><span className="eyebrow">DSP CHAIN</span><h2>DSP Manager</h2></div>
        <small>{canWriteGroup("dsp") ? "活动链可调" : "只读 / 原生回退"}</small>
      </div>
      {!canReadGroup("dsp") ? (
        <GroupUnavailable reason={groupReason("dsp")} onOpenNative={() => openNativeSettings("dsp", nativeDsp)} />
      ) : (
        <>
          <div className="dsp-manager-grid">
            <section className="dsp-manager-pane">
              <header><span>活动 DSP</span><small>{draft.dsp.chain.length}</small></header>
              <div className="dsp-manager-list">
                {draft.dsp.chain.map((entry, index) => (
                  <div className="dsp-entry" key={`${entry.instanceId || entry.ownerId}-${index}`}>
                    <div className="dsp-row">
                      <span className="dsp-row__handle">⋮⋮</span>
                      <b>{index + 1}</b>
                      <span>{entry.name}</span>
                      <div className="dsp-row__actions">
                        <button disabled={!canWriteGroup("dsp") || index === 0} onClick={() => moveDspEntry(index, -1)} title="上移">↑</button>
                        <button disabled={!canWriteGroup("dsp") || index === draft.dsp.chain.length - 1} onClick={() => moveDspEntry(index, 1)} title="下移">↓</button>
                        <button disabled={!canWriteGroup("dsp")} onClick={() => setDspChain(draft.dsp.chain.filter((_, itemIndex) => itemIndex !== index))} title="从链中移除">×</button>
                      </div>
                    </div>
                    {isEqualizer(entry) && (
                      <div className="dsp-equalizer" data-testid={`dsp-equalizer-${index}`}>
                        {equalizerBands(entry).map((value, bandIndex) => (
                          <label key={eqFrequencies[bandIndex]}>
                            <span>{eqFrequencies[bandIndex]}</span>
                            <input
                              aria-label={`${eqFrequencies[bandIndex]} Hz`}
                              disabled={!canWriteGroup("dsp")}
                              max={20}
                              min={-20}
                              onChange={(event) => updateEqBand(index, bandIndex, Number(event.target.value))}
                              step={1}
                              type="number"
                              value={value}
                            />
                          </label>
                        ))}
                      </div>
                    )}
                    {!isEqualizer(entry) && entry.configurable && (
                      <div className="dsp-entry__fallback">
                        参数页尚无专属适配器。
                        <button className="audio-native-link" onClick={() => openNativeSettings("dsp", nativeDsp)}>打开原生 DSP Manager</button>
                      </div>
                    )}
                  </div>
                ))}
                {draft.dsp.chain.length === 0 && <div className="audio-list-empty">当前没有活动 DSP。</div>}
              </div>
            </section>
            <section className="dsp-manager-pane">
              <header><span>可用 DSP</span><small>{draft.dsp.available.length}</small></header>
              <div className="dsp-manager-list">
                {draft.dsp.available.map((entry) => (
                  <div className="dsp-available-row" key={entry.ownerId}>
                    <span>{entry.name}</span>
                    <button
                      aria-label={`添加 ${entry.name}`}
                      disabled={!canWriteGroup("dsp")}
                      onClick={() => addDspEntry(entry)}
                      title="添加到活动链"
                    >+</button>
                  </div>
                ))}
                {draft.dsp.available.length === 0 && <div className="audio-list-empty">没有可用 DSP。</div>}
              </div>
            </section>
          </div>
          <div className="audio-dsp-presets">
            <span>DSP 链预设</span>
            <Select
              ariaLabel="DSP 链预设"
              disabled={!canWriteGroup("dsp") || draft.dsp.presets.length === 0}
              onChange={(value) => audioSettingsActions.updateDraft({
                dsp: { ...draft.dsp, loadPreset: Number(value) },
              })}
              options={(draft.dsp.presets.length > 0
                ? draft.dsp.presets
                : [{ index: 0, name: "无已保存预设", selected: true }]
              ).map((preset) => ({ value: String(preset.index), label: preset.name }))}
              value={String(draft.dsp.loadPreset ?? draft.dsp.selectedPreset ?? draft.dsp.presets.find((preset) => preset.selected)?.index ?? 0)}
            />
            <span>{draft.dsp.loadPreset != null ? "点击应用后载入" : "当前预设"}</span>
            <button className="audio-native-link" onClick={() => openNativeSettings("dsp", nativeDsp)}>保存 / 删除预设</button>
          </div>
          <div className="audio-dsp-add">
            <Select
              ariaLabel="本地 18 段均衡器预设"
              disabled={localEqPresets.length === 0}
              onChange={setLocalEqPreset}
              options={localEqPresets.length > 0
                ? localEqPresets.map((preset, index) => ({ value: String(index), label: preset.name }))
                : [{ value: "0", label: "尚未导入本地预设" }]}
              value={localEqPreset}
            />
            <button className="secondary-button" disabled={!canWriteGroup("dsp") || localEqPresets.length === 0} onClick={applyLocalEqPreset}>载入本地预设</button>
            <button className="secondary-button" disabled={importingEq} onClick={importFoobakaEqPresets}>{importingEq ? "导入中…" : "导入 Foobaka 预设"}</button>
          </div>
          <p className="audio-field-note">foobar 的活动链没有“禁用但保留”状态：移除即停用。所有可用 DSP 都能加入链；只有官方 Equalizer 的 18 段参数已完成类型化编辑，其余配置弹窗按组件精确回退。</p>
        </>
      )}
    </section>
  );

  const sourceOptions: SelectOption[] = [
    { value: "byPlaybackOrder", label: "按播放顺序" },
    { value: "track", label: "按曲目" },
    { value: "album", label: "按专辑" },
    { value: "none", label: "关闭" },
  ];
  const processingOptions: SelectOption[] = [
    { value: "gainAndPeak", label: "应用增益并防止削波" },
    { value: "gain", label: "仅应用增益" },
    { value: "peak", label: "仅峰值" },
    { value: "none", label: "关闭" },
  ];
  const preampWithoutRgConstraint = settings.replayGain.constraints?.preampWithoutRgDb ?? {
    min: -6,
    max: 6,
    step: 0.1,
  };
  const preampWithRgConstraint = settings.replayGain.constraints?.preampWithRgDb ?? {
    min: -6,
    max: 6,
    step: 0.1,
  };
  const sectionReplayGain = (
    <section className="audio-section" id="audio-replaygain">
      <div className="audio-section__heading"><div><span className="eyebrow">REPLAYGAIN</span><h2>ReplayGain</h2></div><small>音量一致性</small></div>
      {!canReadGroup("replayGain") ? (
        <GroupUnavailable reason={groupReason("replayGain")} onOpenNative={() => openNativeSettings("playback", nativePlayback)} />
      ) : (
        <>
          <div className="audio-fields audio-fields--two">
            <SelectField disabled={!canWriteGroup("replayGain")} label="源模式" onChange={(value) => updateReplayGain({ sourceMode: value as AudioReplayGainSourceMode })} options={sourceOptions} value={draft.replayGain.sourceMode} />
            <SelectField disabled={!canWriteGroup("replayGain")} label="处理" onChange={(value) => updateReplayGain({ processingMode: value as AudioReplayGainProcessingMode })} options={processingOptions} value={draft.replayGain.processingMode} />
          </div>
          <div className="audio-fields audio-fields--two">
            <label className="audio-range-field"><span>无 RG 信息时</span><input disabled={!canWriteGroup("replayGain")} onChange={(event) => updateReplayGain({ preampWithoutRgDb: Number(event.target.value) })} max={preampWithoutRgConstraint.max} min={preampWithoutRgConstraint.min} step={preampWithoutRgConstraint.step} type="range" value={draft.replayGain.preampWithoutRgDb} /><output>{draft.replayGain.preampWithoutRgDb.toFixed(1)} dB</output></label>
            <label className="audio-range-field"><span>有 RG 信息时</span><input disabled={!canWriteGroup("replayGain")} onChange={(event) => updateReplayGain({ preampWithRgDb: Number(event.target.value) })} max={preampWithRgConstraint.max} min={preampWithRgConstraint.min} step={preampWithRgConstraint.step} type="range" value={draft.replayGain.preampWithRgDb} /><output>{draft.replayGain.preampWithRgDb.toFixed(1)} dB</output></label>
          </div>
        </>
      )}
    </section>
  );

  const sectionPlayback = (
    <section className="audio-section" id="audio-playback">
      <div className="audio-section__heading"><div><span className="eyebrow">PLAYBACK + BUFFERING</span><h2>播放与缓冲</h2></div><small>分组独立应用</small></div>
      {!canReadGroup("playback") ? (
        <GroupUnavailable reason={groupReason("playback")} onOpenNative={() => openNativeSettings("playback", nativePlayback)} />
      ) : (
        <div className="audio-subgroup">
          <h3>播放</h3>
          {draft.playback.orders.length > 0 && (
            <SelectField
              disabled={!canWriteGroup("playback")}
              label="播放顺序"
              onChange={(activeOrderId) => audioSettingsActions.updateDraft({ playback: { ...draft.playback, activeOrderId } })}
              options={draft.playback.orders.map((order) => ({ value: order.id, label: order.name }))}
              value={draft.playback.activeOrderId ?? draft.playback.orders[0].id}
            />
          )}
          <AdvancedSettingsEditor
            accessReason={groupReason("playback")}
            canWrite={canWriteGroup("playback")}
            entries={draft.playback.entries ?? []}
            onChange={(guid, value) => updateAdvancedEntry("playback", guid, value)}
            onOpenNative={() => openNativeSettings("playback", nativePlayback)}
          />
        </div>
      )}
      <div className="audio-subgroup">
        <h3>缓冲</h3>
        {!canReadGroup("buffering") ? (
          <GroupUnavailable reason={groupReason("buffering")} onOpenNative={() => openNativeSettings("playback", nativePlayback)} />
        ) : (
          <AdvancedSettingsEditor
            accessReason={groupReason("buffering")}
            canWrite={canWriteGroup("buffering")}
            entries={draft.buffering.entries}
            onChange={(guid, value) => updateAdvancedEntry("buffering", guid, value)}
            onOpenNative={() => openNativeSettings("playback", nativePlayback)}
          />
        )}
      </div>
    </section>
  );

  const sectionDecoding = (
    <section className="audio-section" id="audio-decoding">
      <div className="audio-section__heading"><div><span className="eyebrow">DECODING</span><h2>解码器优先级</h2></div><small>真实清单 · 排序由 foobar 管理</small></div>
      <p className="audio-components-copy">以下顺序来自 <code>input_manager_v3</code>。SDK 没有启用/排序 setter，因此这里如实只读；配置按钮会精确打开对应解码器或 Decoding 页。</p>
      <div className="audio-decoder-table" role="table" aria-label="foobar 解码器优先级">
        <div className="audio-decoder-row audio-decoder-row--head" role="row"><span>启用</span><span>顺序</span><span>解码器</span><span>配置</span></div>
        {draft.decoding.decoders.map((decoder) => {
          const preference = settings.nativePreferences.find((page) => page.guid === decoder.preferencesGuid);
          return (
            <div className="audio-decoder-row" key={decoder.guid} role="row">
              <input aria-label={`${decoder.name} 启用状态`} checked={decoder.enabled} disabled readOnly type="checkbox" />
              <span>{decoder.priority == null ? "—" : decoder.priority + 1}</span>
              <span>{decoder.name}{decoder.lowMerit ? <small>低优先级</small> : null}</span>
              <button
                className="audio-native-link"
                onClick={() => openNativeSettings("decoding", preference ?? nativeDecoding)}
              >{decoder.configurable ? "配置" : "调整顺序"}</button>
            </div>
          );
        })}
        {draft.decoding.decoders.length === 0 && <div className="audio-list-empty">Bridge 尚未返回解码器清单。</div>}
      </div>
      <div className="audio-subgroup">
        <h3>Additional settings</h3>
        {!canReadGroup("decoding") ? (
          <GroupUnavailable reason={groupReason("decoding")} onOpenNative={() => openNativeSettings("decoding", nativeDecoding)} />
        ) : (
          <AdvancedSettingsEditor
            accessReason={groupReason("decoding")}
            canWrite={canWriteGroup("decoding")}
            entries={draft.decoding.entries}
            onChange={(guid, value) => updateAdvancedEntry("decoding", guid, value)}
            onOpenNative={() => openNativeSettings("decoding", nativeDecoding)}
          />
        )}
      </div>
    </section>
  );

  const sectionNetwork = (
    <section className="audio-section" id="audio-network">
      <div className="audio-section__heading"><div><span className="eyebrow">NETWORK</span><h2>网络</h2></div><small>代理凭据不离开 foobar</small></div>
      {canReadGroup("network") ? (
        <div className="network-settings-grid">
          <div className="network-setting-card">
            <div className="network-setting-card__heading">
              <div><h3>代理服务器</h3><p>模式由 Phoobarium 写入；地址与凭据仍由 foobar 原生页保管。</p></div>
              <button className="audio-native-link" disabled={!nativeNetworking} onClick={() => openNativeSettings(undefined, nativeNetworking)}>编辑地址</button>
            </div>
            {draft.network.proxy.supported ? (
              <div className="network-proxy-options" role="radiogroup" aria-label="代理服务器模式">
                {([
                  { mode: "none", label: "不使用代理" },
                  { mode: "system", label: "使用系统代理" },
                  { mode: "manual", label: "使用手动代理" },
                ] as Array<{ mode: AudioNetworkProxyMode; label: string }>).map((option) => {
                  const manualUnavailable = option.mode === "manual" && !draft.network.proxy.manualAddressConfigured;
                  return (
                    <label className={manualUnavailable ? "is-disabled" : ""} key={option.mode}>
                      <input
                        checked={draft.network.proxy.mode === option.mode}
                        disabled={!canWriteGroup("network") || manualUnavailable}
                        name="network-proxy-mode"
                        onChange={() => updateNetworkProxyMode(option.mode)}
                        type="radio"
                        value={option.mode}
                      />
                      <span>{option.label}</span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className="audio-coverage-row is-partial">
                <span>代理模式</span>
                <span>{draft.network.proxy.reason ?? "当前 Bridge 未暴露可验证的代理模式"}</span>
                <button className="audio-native-link" onClick={() => openNativeSettings(undefined, nativeNetworking)}>打开 Networking</button>
              </div>
            )}
            <div className={`network-secret-status${draft.network.proxy.manualAddressConfigured ? " is-configured" : ""}`}>
              <span>手动代理地址</span>
              <b>{draft.network.proxy.manualAddressConfigured ? "已在 foobar 中配置" : "尚未配置"}</b>
              <small>地址内容不会通过 Bridge 返回，也不会进入日志或前端状态。</small>
            </div>
          </div>

          <div className="network-setting-card network-setting-card--toggle">
            <div className="network-setting-card__heading">
              <div><h3>电台曲名</h3><p>对应 foobar Networking 页的 “Enable radio song titles”。</p></div>
              {draft.network.radioSongTitles.supported && (
                <Toggle
                  checked={draft.network.radioSongTitles.enabled}
                  disabled={!canWriteGroup("network")}
                  label="启用电台曲名"
                  onChange={updateRadioSongTitles}
                />
              )}
            </div>
            {!draft.network.radioSongTitles.supported && (
              <div className="audio-coverage-row is-partial">
                <span>电台曲名</span>
                <span>{draft.network.radioSongTitles.reason ?? "当前 Bridge 未暴露此设置"}</span>
                <button className="audio-native-link" onClick={() => openNativeSettings(undefined, nativeNetworking)}>打开 Networking</button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <GroupUnavailable reason={groupReason("network")} onOpenNative={() => openNativeSettings(undefined, nativeNetworking)} />
      )}
      <div className="native-preference-list">
        {[
          { title: "Saved Passwords", description: "凭据的添加、移除与 Reveal 只在 foobar 原生窗口完成。", target: nativeSavedPasswords },
          { title: "UPnP Remote Control", description: "局域网授权、设备名称与监听端口。", target: nativeRemoteControl },
          { title: "Streaming to Devices", description: "设备兼容配置、发现结果与详细日志。", target: nativeStreaming },
        ].map((item) => (
          <div className="native-preference-row" key={item.title}>
            <div><b>{item.title}</b><span>{item.description}</span></div>
            <button className="secondary-button" disabled={!item.target} onClick={() => openNativeSettings(undefined, item.target)}>打开</button>
          </div>
        ))}
      </div>
      <div className="audio-subgroup">
        <h3>Additional settings</h3>
        {!canReadGroup("network") ? (
          <GroupUnavailable reason={groupReason("network")} onOpenNative={() => openNativeSettings(undefined, nativeNetworking)} />
        ) : (
          <AdvancedSettingsEditor
            accessReason={groupReason("network")}
            canWrite={canWriteGroup("network")}
            entries={draft.network.entries}
            onChange={(guid, value) => updateAdvancedEntry("network", guid, value)}
            onOpenNative={() => openNativeSettings(undefined, nativeNetworking)}
          />
        )}
      </div>
    </section>
  );

  const sectionAdvanced = (
    <section className="audio-section" id="audio-advanced">
      <div className="audio-section__heading"><div><span className="eyebrow">ADVANCED</span><h2>Advanced</h2></div><small>紧凑树 · 可搜索</small></div>
      <p className="audio-components-copy">正常视图只保留名称、值、默认值和重启影响；GUID 与验证细节收进每行的诊断展开区。</p>
      {!canReadGroup("advanced") ? (
        <GroupUnavailable reason={groupReason("advanced")} onOpenNative={() => openNativeSettings("advanced", nativeAdvanced)} />
      ) : (
        <AdvancedSettingsEditor
          accessReason={groupReason("advanced")}
          canWrite={canWriteGroup("advanced")}
          entries={draft.advanced.entries}
          onChange={(guid, value) => updateAdvancedEntry("advanced", guid, value)}
          onOpenNative={() => openNativeSettings("advanced", nativeAdvanced)}
          searchable
        />
      )}
    </section>
  );

  const sectionComponents = (
    <section className="audio-section" id="audio-components">
      <div className="audio-section__heading"><div><span className="eyebrow">COMPONENTS</span><h2>组件</h2></div><small>只读清单</small></div>
      {!canReadGroup("components") ? (
        <GroupUnavailable reason={groupReason("components")} onOpenNative={() => openNativeSettings("components", nativeComponents)} />
      ) : (
        <>
          <div className="audio-component-table" role="table" aria-label="foobar 组件">
            <div className="audio-component-row audio-component-row--head" role="row"><span>文件</span><span>名称</span><span>版本</span><span>加载状态</span></div>
            {settings.components.map((component) => (
              <div className="audio-component-row" key={`${component.file}:${component.name}`} role="row">
                <code>{component.file}</code>
                <span>{component.name}</span>
                <span>{component.version}</span>
                <span className={`audio-component-status audio-component-status--${component.loadStatus}`}>{component.loadStatus}{component.reason ? ` · ${component.reason}` : ""}</span>
              </div>
            ))}
            {settings.components.length === 0 && <div className="audio-group-empty">Bridge 未返回组件清单。</div>}
          </div>
          <div className="audio-component-actions"><button className="secondary-button" onClick={() => openNativeSettings("components", nativeComponents)}>打开 foobar 原生设置</button><span>组件信息不会进入 apply payload。</span></div>
        </>
      )}
    </section>
  );

  const activeSection = tab === "output"
    ? sectionOutput
    : tab === "dsp"
      ? sectionDsp
      : tab === "replaygain"
        ? sectionReplayGain
        : tab === "playback"
          ? sectionPlayback
          : tab === "decoding"
            ? sectionDecoding
            : tab === "network"
              ? sectionNetwork
              : tab === "advanced"
                ? sectionAdvanced
                : tab === "components"
                  ? sectionComponents
                  : <>{sectionOutput}{sectionDsp}{sectionReplayGain}{sectionPlayback}{sectionDecoding}{sectionNetwork}{sectionAdvanced}{sectionComponents}</>;

  return (
    <div className="page page-audio" data-testid="page-audio">
      <header className="audio-page__header">
        <div><span className="eyebrow">PHOOBARIUM CORE</span><h1>音频引擎</h1><p>{foobarVersion} · {bridgeVersion} · <span className={`audio-status audio-status--${status}`}><i /> {stateLabel[status]}</span></p></div>
        <span className="audio-page__mock">{bootstrap?.player.mock ? "浏览器演示数据 · 非 foobar" : `Schema v${settings.schemaVersion}`}</span>
      </header>
      <div className="audio-page__body">
        <nav className="audio-tabs" aria-label="音频引擎设置">
          {tabs.map((item) => <button className={tab === item.id ? "is-active" : ""} key={item.id} onClick={() => setTab(item.id)}><Icon name={item.icon} size={16} />{item.label}</button>)}
        </nav>
        <div className="audio-page__workspace">
          <main className="audio-content">
            <div className="audio-content__toolbar"><span>{tab === "overview" ? "概览" : tabs.find((item) => item.id === tab)?.label}</span><span>{loading ? "正在读取 Bridge 设置…" : loaded ? `Schema ${settings.schemaVersion} · 修订 ${settings.revision}` : "等待 Bridge 设置"}</span></div>
            {conflict && <div className="audio-alert audio-alert--conflict">{conflict.message}<button className="secondary-button" onClick={() => audioSettingsActions.refresh()}>重新加载</button><button className="secondary-button" onClick={() => audioSettingsActions.rollback()}>回滚本地修改</button></div>}
            {!hasAuthoritativeSettings && <section className="audio-settings-state" aria-live="polite"><Icon name="settings" size={24} /><div><h2>{loading ? "正在读取音频设置" : "暂时无法读取音频设置"}</h2><p>{settingsError ?? "Phoobarium 正在等待私有 foobar Bridge 返回真实配置。这里不会显示可编辑的预览值。"}</p></div><button className="secondary-button" disabled={loading} onClick={() => audioSettingsActions.refresh()}>{loading ? "读取中…" : "重试"}</button></section>}
            {hasAuthoritativeSettings && settingsError && !conflict && <div className="audio-alert">{settingsError}</div>}
            {hasAuthoritativeSettings && lastApplyResult && lastApplyResult.restartRequired !== "none" && <div className="audio-alert audio-alert--restart">最近一次应用：{restartLabel[lastApplyResult.restartRequired]}。已应用组：{lastApplyResult.appliedGroups.join("、")}。</div>}
            {hasAuthoritativeSettings && activeSection}
          </main>
        </div>
      </div>
      <div className="audio-action-rail">
        <footer className={`audio-footer${dirtyGroups.length > 0 ? " is-dirty" : ""}`}>
          <span>{dirtyGroups.length > 0 ? `未应用：${dirtyGroups.join("、")}` : hasAuthoritativeSettings ? "每个分组按 Bridge 的 capability 与 groupAccess 独立授权" : "等待读取真实设置后才允许编辑"}</span>
          <div>
            <button className="secondary-button" onClick={() => openNativeSettings()}>打开 foobar 原生设置</button>
            <button className="secondary-button" disabled={applying || dirtyGroups.length === 0} onClick={() => audioSettingsActions.rollback()}>回滚</button>
            <button aria-busy={applying} className={`primary-button primary-button--compact${applying ? " is-loading" : ""}`} disabled={!canApply} onClick={apply}>{applying ? "应用中…" : "应用"}</button>
          </div>
        </footer>
      </div>
      {notice && <div className="page-notice" role="status">{notice}</div>}
      {degradedState?.message && !settingsError && <span className="sr-only">{degradedState.message}</span>}
    </div>
  );
}
