import { useEffect, useMemo, useRef, useState } from "react";
import {
  backend,
  describeBackendError,
  type AppBootstrap,
  type AudioReplayGainProcessingMode,
  type AudioReplayGainSourceMode,
  type BackendStatus,
  type BridgeStatus,
  type NativePreferencesPage,
} from "../services/backend";
import {
  audioSettingsActions,
  useAudioSettingsStore,
} from "../store/audioSettingsStore";
import { Icon } from "../components/ui/Icon";
import { Select } from "../components/ui/MenuSurface";

type AudioTab = "overview" | "output" | "dsp" | "replaygain" | "playback" | "components";
type SelectOption = string | { value: string; label: string };

const tabs: Array<{ id: AudioTab; label: string; icon: "settings" | "volume" | "music" | "queue" | "playlist" }> = [
  { id: "overview", label: "概览", icon: "settings" },
  { id: "output", label: "输出", icon: "volume" },
  { id: "dsp", label: "DSP", icon: "music" },
  { id: "replaygain", label: "ReplayGain", icon: "volume" },
  { id: "playback", label: "播放", icon: "queue" },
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

function Toggle({ checked, label, onChange, disabled = false }: { checked: boolean; label: string; onChange?: (checked: boolean) => void; disabled?: boolean }) {
  return (
    <label className="audio-toggle">
      <span>{label}</span>
      <input checked={checked} disabled={disabled} onChange={(event) => onChange?.(event.target.checked)} type="checkbox" />
      <i />
    </label>
  );
}

function SelectField({ disabled = false, label, value, options, onChange }: { disabled?: boolean; label: string; value: string; options: SelectOption[]; onChange: (value: string) => void }) {
  const normalized = options.map((option) => typeof option === "string" ? { value: option, label: option } : option);
  return (
    <div className="audio-field">
      <span>{label}</span>
      <Select ariaLabel={label} disabled={disabled} onChange={onChange} options={normalized} value={value} />
    </div>
  );
}

function supportedOptionValues(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string | number => typeof item === "string" || typeof item === "number").map(String)
    : [];
}

function isSupported(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value && typeof value === "object" && Object.keys(value).length > 0);
}

export function AudioEnginePage() {
  const [tab, setTab] = useState<AudioTab>("overview");
  const [bootstrap, setBootstrap] = useState<AppBootstrap | null>(null);
  const [bridge, setBridge] = useState<BridgeStatus | null>(null);
  const [backendStatus, setBackendStatus] = useState<BackendStatus | null>(null);
  const playback = { resume: true, stopAfterTrack: false, cursor: true };
  const [notice, setNotice] = useState<string | null>(null);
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
      void Promise.allSettled([
        backend.hideNativeUi(),
        audioSettingsActions.refresh(),
      ]);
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
      if (active) return;
      stop();
    });
    return () => {
      active = false;
      void audioSettingsActions.unsubscribe();
    };
  }, []);

  const status = backendStatus?.state ?? "stopped";
  const bridgeVersion = bridge?.protocolVersion ? `Bridge v${bridge.protocolVersion}` : "Bridge 字段待提供";
  const foobarVersion = bridge?.foobarVersion ?? backendStatus?.version ?? "foobar 版本待提供";
  const capabilityNames = settings.capabilities ?? [];
  const componentFallback = degraded || (capabilityNames.length > 0 && !capabilityNames.includes("host.openPreferences"));
  const hasAuthoritativeSettings = loaded && !loading;
  const canWrite = hasAuthoritativeSettings && !degraded && (capabilityNames.length === 0 || capabilityNames.includes("audio.settings.write"));

  const devices = useMemo(() => draft.output.devices.length > 0 ? draft.output.devices : settings.output.devices, [draft.output.devices, settings.output.devices]);
  const currentOutput = draft.output.current;
  const selectedDeviceRecord = devices.find((device) => device.outputId === currentOutput.outputId && device.deviceId === currentOutput.deviceId) ?? devices[0];
  const selectedDevice = selectedDeviceRecord ? `${selectedDeviceRecord.outputId}::${selectedDeviceRecord.deviceId}` : "";
  const selectedMode = currentOutput.mode ? String(currentOutput.mode) : "";
  const selectedFormat = String(currentOutput.format ?? currentOutput.bitDepth ?? "32-bit float");
  const bufferValue = Number(currentOutput.bufferMs ?? 1000);
  const modeOptions = supportedOptionValues(draft.output.supports.modes);
  const bitDepthOptions = supportedOptionValues(draft.output.supports.bitDepth);
  const ditherOptions = supportedOptionValues(draft.output.supports.dither);
  const supportsBuffer = isSupported(draft.output.supports.buffer);
  const supportsBitDepth = bitDepthOptions.length > 0 || isSupported(draft.output.supports.bitDepth);
  const supportsDither = ditherOptions.length > 0 || isSupported(draft.output.supports.dither);
  const supportsFades = isSupported(draft.output.supports.fades);

  const updateOutput = (patch: Partial<typeof currentOutput>) => {
    audioSettingsActions.updateDraft({ output: { ...draft.output, current: { ...currentOutput, ...patch } } });
  };
  const updateDspEntry = (index: number, enabled: boolean) => {
    const chain = draft.dsp.chain.map((entry, entryIndex) => entryIndex === index ? { ...entry, enabled } : entry);
    audioSettingsActions.updateDraft({ dsp: { ...draft.dsp, chain } });
  };
  const updateReplayGain = (patch: Partial<typeof draft.replayGain>) => {
    audioSettingsActions.updateDraft({ replayGain: { ...draft.replayGain, ...patch } });
  };

  const apply = () => {
    void audioSettingsActions.apply().then((result) => {
      setNotice(result ? "音频设置已应用。" : "音频设置未应用，请检查 Bridge 能力或冲突提示。 ");
      if (result) {
        if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
        noticeTimer.current = window.setTimeout(() => setNotice(null), 2_000);
      }
    }).catch((error) => setNotice(describeBackendError(error)));
  };

  const nativePageForTab = (value: AudioTab): NativePreferencesPage =>
    value === "dsp" ? "dsp" : value === "playback" ? "playback" : value === "components" ? "components" : "output";

  const openNativeSettings = (page: NativePreferencesPage = nativePageForTab(tab)) => {
    if (noticeTimer.current !== null) window.clearTimeout(noticeTimer.current);
    setNotice("正在打开 foobar 原生设置…");
    void backend.audioOpenNativePreferences(page).then((result) => {
      nativePreferencesOpened.current = result.opened;
      setNotice(result.opened ? "已打开 foobar 原生设置。" : result.message ?? "未能打开 foobar 原生设置。");
      if (result.opened) noticeTimer.current = window.setTimeout(() => setNotice(null), 2_000);
    }).catch((error) => setNotice(`无法打开原生设置：${describeBackendError(error)}`));
  };

  const sectionOutput = (
    <section className="audio-section" id="audio-output">
      <div className="audio-section__heading"><div><span className="eyebrow">OUTPUT</span><h2>输出</h2></div><small>主输出链路</small></div>
      <div className="audio-fields audio-fields--two">
        <SelectField disabled={!canWrite} label="输出设备" onChange={(value) => { const [outputId, ...deviceParts] = value.split("::"); const deviceId = deviceParts.join("::"); updateOutput({ outputId, deviceId: deviceId || null }); }} options={devices.length > 0 ? devices.map((device) => ({ value: `${device.outputId}::${device.deviceId}`, label: device.displayName })) : [{ value: "", label: "设备字段待提供" }]} value={selectedDevice} />
        {modeOptions.length > 0 && selectedMode && <SelectField disabled={!canWrite} label="输出模式" onChange={(value) => updateOutput({ mode: value })} options={modeOptions.map((value) => ({ value, label: value }))} value={selectedMode} />}
      </div>
      {supportsBuffer && <label className="audio-range-field"><span>缓冲长度</span><input disabled={!canWrite} max={typeof draft.output.supports.buffer === "object" && draft.output.supports.buffer !== null && "maxMs" in draft.output.supports.buffer ? Number(draft.output.supports.buffer.maxMs) : 2000} min={typeof draft.output.supports.buffer === "object" && draft.output.supports.buffer !== null && "minMs" in draft.output.supports.buffer ? Number(draft.output.supports.buffer.minMs) : 50} onChange={(event) => updateOutput({ bufferMs: Number(event.target.value) })} step={typeof draft.output.supports.buffer === "object" && draft.output.supports.buffer !== null && "stepMs" in draft.output.supports.buffer ? Number(draft.output.supports.buffer.stepMs) : 10} type="range" value={bufferValue} /><output>{bufferValue} ms</output></label>}
      {supportsBitDepth && <SelectField disabled={!canWrite} label="位深" onChange={(value) => updateOutput({ bitDepth: value, format: value })} options={(bitDepthOptions.length > 0 ? bitDepthOptions : [String(currentOutput.bitDepth)]).map((value) => ({ value, label: value }))} value={selectedFormat} />}
      {ditherOptions.length > 0 && typeof currentOutput.dither === "string" && <SelectField disabled={!canWrite} label="抖动" onChange={(value) => updateOutput({ dither: value })} options={ditherOptions.map((value) => ({ value, label: value }))} value={String(currentOutput.dither)} />}
      {supportsDither && (ditherOptions.length === 0 || typeof currentOutput.dither !== "string") && <Toggle checked={Boolean(currentOutput.dither)} disabled={!canWrite} label="抖动" onChange={(checked) => updateOutput({ dither: checked })} />}
      {supportsFades && <Toggle checked={Boolean(currentOutput.fades)} disabled={!canWrite} label="输出淡入淡出" onChange={(checked) => updateOutput({ fades: checked })} />}
      <p className="audio-field-note">{degradedState?.message ?? "设备、位深、抖动和淡入淡出只显示 foobar 当前输出模块声明支持的字段。输出模式未声明时不提供猜测性的共享/独占开关。"}</p>
    </section>
  );

  const sectionDsp = (
    <section className="audio-section" id="audio-dsp">
      <div className="audio-section__heading"><div><span className="eyebrow">DSP CHAIN</span><h2>DSP</h2></div><div className="audio-inline-actions"><Select ariaLabel="DSP 预设" disabled={!canWrite} onChange={(value) => audioSettingsActions.updateDraft({ dsp: { ...draft.dsp, selectedPreset: Number(value) } })} options={(draft.dsp.presets.length ? draft.dsp.presets : [{ index: 0, name: "当前预设", selected: true }]).map((preset) => ({ value: String(preset.index), label: preset.name }))} value={String(draft.dsp.selectedPreset ?? draft.dsp.presets.find((preset) => preset.selected)?.index ?? 0)} /><button className="icon-button icon-button--quiet" aria-label="打开 DSP 原生设置" onClick={() => openNativeSettings("dsp")}><Icon name="more" size={16} /></button></div></div>
      <div className="dsp-list">{draft.dsp.chain.map((entry, index) => <div className="dsp-row" key={entry.instanceId}><span className="dsp-row__handle">⋮⋮</span><b>{index + 1}</b><span>{entry.name}</span><Toggle checked={entry.enabled !== false} disabled={!canWrite} label={`启用 ${entry.name}`} onChange={(checked) => updateDspEntry(index, checked)} /></div>)}{draft.dsp.chain.length === 0 && <div className="library-empty">当前 Bridge 未返回 DSP 链。</div>}</div>
      <button className="secondary-button" onClick={() => openNativeSettings("dsp")}>编辑参数</button>
      <p className="audio-field-note">仅展示 Bridge 声明的 DSP 链；第三方参数仍通过 foobar 原生设置打开。</p>
    </section>
  );

  const sourceOptions: SelectOption[] = [{ value: "byPlaybackOrder", label: "按播放顺序" }, { value: "track", label: "按曲目" }, { value: "album", label: "按专辑" }, { value: "none", label: "关闭" }];
  const processingOptions: SelectOption[] = [{ value: "gainAndPeak", label: "应用增益并防止削波" }, { value: "gain", label: "仅应用增益" }, { value: "peak", label: "仅峰值" }, { value: "none", label: "关闭" }];
  const sectionReplayGain = (
    <section className="audio-section" id="audio-replaygain">
      <div className="audio-section__heading"><div><span className="eyebrow">REPLAYGAIN</span><h2>ReplayGain</h2></div><small>音量一致性</small></div>
      <div className="audio-fields audio-fields--two"><SelectField disabled={!canWrite} label="源模式" onChange={(value) => updateReplayGain({ sourceMode: value as AudioReplayGainSourceMode })} options={sourceOptions} value={draft.replayGain.sourceMode} /><SelectField disabled={!canWrite} label="处理" onChange={(value) => updateReplayGain({ processingMode: value as AudioReplayGainProcessingMode })} options={processingOptions} value={draft.replayGain.processingMode} /></div>
      <div className="audio-fields audio-fields--two"><label className="audio-range-field"><span>预放大（跟踪增益）</span><input disabled={!canWrite} onChange={(event) => updateReplayGain({ preampWithoutRgDb: Number(event.target.value) })} max={6} min={-6} type="range" value={draft.replayGain.preampWithoutRgDb} /><output>{draft.replayGain.preampWithoutRgDb.toFixed(1)} dB</output></label><label className="audio-range-field"><span>预放大（专辑增益）</span><input disabled={!canWrite} onChange={(event) => updateReplayGain({ preampWithRgDb: Number(event.target.value) })} max={6} min={-6} type="range" value={draft.replayGain.preampWithRgDb} /><output>{draft.replayGain.preampWithRgDb.toFixed(1)} dB</output></label></div>
    </section>
  );

  const sectionPlayback = (
    <section className="audio-section" id="audio-playback">
      <div className="audio-section__heading"><div><span className="eyebrow">PLAYBACK</span><h2>播放</h2></div><small>{draft.playback.activeName ?? "当前播放顺序"}</small></div>
      <div className="audio-toggles"><Toggle checked={playback.resume} disabled label="恢复播放状态" /><Toggle checked={playback.stopAfterTrack} disabled label="当前曲目后停止" /><Toggle checked={playback.cursor} disabled label="播放跟随光标" /></div>
      <p className="audio-field-note">播放行为字段尚未由 Bridge 暴露；这些选项只读并通过原生设置调整。</p>
      {draft.playback.orders.length > 0 && <p className="audio-field-note">播放顺序：{draft.playback.orders.map((order) => order.name).join(" · ")}</p>}
    </section>
  );

  const sectionComponents = (
    <section className="audio-section" id="audio-components">
      <div className="audio-section__heading"><div><span className="eyebrow">COMPONENTS</span><h2>组件</h2></div><small>{componentFallback ? "能力待提供" : "Bridge 直连"}</small></div>
      <p className="audio-components-copy">Phoobarium 只管理核心输出、DSP、ReplayGain 与播放字段。第三方组件的专属配置请在 foobar 原生界面完成。</p>
      <div className="audio-component-actions"><button className="secondary-button" onClick={() => openNativeSettings("components")}>打开 foobar 原生设置</button><span>{componentFallback ? "当前为安全回退：不会伪造组件设置。" : `已连接 ${bridge?.connectedClient}`}</span></div>
    </section>
  );

  const activeSection = tab === "output" ? sectionOutput : tab === "dsp" ? sectionDsp : tab === "replaygain" ? sectionReplayGain : tab === "playback" ? sectionPlayback : tab === "components" ? sectionComponents : <>{sectionOutput}{sectionDsp}{sectionReplayGain}{sectionPlayback}{sectionComponents}</>;

  return (
    <div className="page page-audio" data-testid="page-audio">
      <header className="audio-page__header"><div><span className="eyebrow">PHOOBARIUM CORE</span><h1>音频引擎</h1><p>{foobarVersion} · {bridgeVersion} · <span className={`audio-status audio-status--${status}`}><i /> {stateLabel[status]}</span></p></div><span className="audio-page__mock">{bootstrap?.player.mock ? "预览 Bridge" : "Bridge SDK"}</span></header>
      <div className="audio-page__body">
        <nav className="audio-tabs" aria-label="音频引擎设置">
          {tabs.map((item) => <button className={tab === item.id ? "is-active" : ""} key={item.id} onClick={() => setTab(item.id)}><Icon name={item.icon} size={16} />{item.label}</button>)}
        </nav>
        <div className="audio-page__workspace">
        <main className="audio-content">
          <div className="audio-content__toolbar"><span>{tab === "overview" ? "概览" : tabs.find((item) => item.id === tab)?.label}</span><span>{loading ? "正在读取 Bridge 设置…" : loaded ? `修订 ${settings.revision}` : "等待 Bridge 设置"}</span></div>
          {conflict && <div className="audio-alert audio-alert--conflict">{conflict.message}<button className="secondary-button" onClick={() => audioSettingsActions.refresh()}>重新加载</button><button className="secondary-button" onClick={() => audioSettingsActions.rollback()}>回滚本地修改</button></div>}
          {!hasAuthoritativeSettings && <section className="audio-settings-state" aria-live="polite"><Icon name="settings" size={24} /><div><h2>{loading ? "正在读取音频设置" : "暂时无法读取音频设置"}</h2><p>{settingsError ?? "Phoobarium 正在等待私有 foobar Bridge 返回真实配置。这里不会再显示浏览器预览数据。"}</p></div><button className="secondary-button" disabled={loading} onClick={() => audioSettingsActions.refresh()}>{loading ? "读取中…" : "重试"}</button></section>}
          {hasAuthoritativeSettings && settingsError && !conflict && <div className="audio-alert">{settingsError}</div>}
          {hasAuthoritativeSettings && activeSection}
        </main>
        </div>
      </div>
      <div className="audio-action-rail">
        <footer className={`audio-footer${dirtyGroups.length > 0 ? " is-dirty" : ""}`}>
          <span>{dirtyGroups.length > 0 ? `未应用：${dirtyGroups.join("、")}` : canWrite ? "设置会通过 Bridge 写入私有播放内核" : hasAuthoritativeSettings ? "当前 Bridge 只读；可打开原生设置或修复 Bridge" : "等待读取真实设置后才允许编辑"}</span>
          <div>
            <button className="secondary-button" onClick={() => openNativeSettings()}>打开 foobar 原生设置</button>
            <button className="secondary-button" disabled={applying || dirtyGroups.length === 0} onClick={() => audioSettingsActions.rollback()}>回滚</button>
            <button aria-busy={applying} className={`primary-button primary-button--compact${applying ? " is-loading" : ""}`} disabled={applying || dirtyGroups.length === 0 || !canWrite} onClick={apply}>{applying ? "应用中…" : "应用"}</button>
          </div>
        </footer>
      </div>
      {notice && <div className="page-notice" role="status">{notice}</div>}
    </div>
  );
}
