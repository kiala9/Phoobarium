import { useCallback, useEffect, useMemo, useState } from "react";
import {
  backend,
  type BackendDiagnostics,
  type BackendStatus,
  type CacheDiagnostics,
  type LibraryRoot,
  type MigrationInspection,
  type MigrationStatus,
} from "../services/backend";
import { libraryActions } from "../store/libraryStore";
import { Icon } from "../components/ui/Icon";
import { playerActions, usePlayerStore } from "../store/playerStore";
import { confirmDialog } from "../components/ui/DialogSurface";

const formatScanTime = (value: string | null) => {
  if (!value || value === new Date(0).toISOString()) return "尚未扫描";
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf()) ? "尚未扫描" : parsed.toLocaleString("zh-CN", { hour12: false });
};

const rootStateLabel = (root: LibraryRoot) => {
  if (root.lastError) return "异常";
  if (root.state === "scanning" || root.state === "indexing") return "扫描中";
  if (root.enabled && root.state === "ready") return "就绪";
  return root.state || "等待";
};

const formatBytes = (value: number) => {
  if (value < 1_024) return `${value} B`;
  if (value < 1_048_576) return `${(value / 1_024).toFixed(1)} KiB`;
  return `${(value / 1_048_576).toFixed(1)} MiB`;
};

const migrationLabel: Record<MigrationStatus["state"], string> = {
  idle: "未开始",
  inspecting: "检查中",
  staging: "准备导入",
  verifying: "校验中",
  committing: "写入媒体库",
  completed: "已完成",
  cancelled: "已取消",
  failed: "失败",
};

export function LibraryPage() {
  const activeTab = usePlayerStore((state) => state.libraryTab);
  const [roots, setRoots] = useState<LibraryRoot[]>([]);
  const [status, setStatus] = useState<BackendStatus | null>(null);
  const [diagnostics, setDiagnostics] = useState<BackendDiagnostics | null>(null);
  const [cache, setCache] = useState<CacheDiagnostics | null>(null);
  const [inspection, setInspection] = useState<MigrationInspection | null>(null);
  const [migration, setMigration] = useState<MigrationStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [nextRoots, nextStatus, nextMigration, nextDiagnostics, nextCache] = await Promise.all([
      backend.libraryListRoots(),
      backend.backendGetStatus(),
      backend.migrationGetStatus(),
      backend.backendGetDiagnostics(),
      backend.cacheGetStatus(),
    ]);
    setRoots(nextRoots);
    setStatus(nextStatus);
    setMigration(nextMigration);
    setDiagnostics(nextDiagnostics);
    setCache(nextCache);
  }, []);

  useEffect(() => {
    void refresh().catch((error) => setNotice(String(error)));
    const timer = window.setInterval(() => {
      void refresh().catch(() => undefined);
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const run = async (name: string, operation: () => Promise<unknown>, message?: string, refreshLibrary = false) => {
    setBusy(name);
    setNotice(null);
    try {
      await operation();
      if (message) setNotice(message);
      await refresh();
      if (refreshLibrary) await libraryActions.refresh();
    } catch (error) {
      setNotice(String(error));
    } finally {
      setBusy(null);
    }
  };

  const inspectMigration = () =>
    void run("inspect", async () => {
      const next = await backend.migrationInspectFoobar();
      setInspection(next);
      setNotice(next.message);
    });

  const startMigration = async () => {
    if (!(await confirmDialog("旧 foobar2000 不会被修改，失败或取消不会提交半成品。", "开始一次性导入", "开始导入"))) return;
    void run("migration", () => backend.migrationStart(true), "迁移已进入 staging。");
  };

  const installBackend = async () => {
    if (!(await confirmDialog("Phoobarium 将下载并校验官方 x64 安装器，然后自动建立私有后端。", "一键安装 foobar2000", "安装"))) return;
    void run("install", async () => {
      const result = await backend.backendInstall(true);
      setNotice(result.message);
    });
  };

  const clearArtworkCache = async () => {
    if (!(await confirmDialog(
      "只会删除可重新生成的 WebP 封面缩略图；媒体文件、歌词和缺图标记不会删除。",
      "清理封面缓存",
      "清理",
    ))) return;
    void run("clear-artwork", async () => {
      const result = await backend.cacheClearArtwork();
      setCache(result.snapshot);
      setNotice(`已清理 ${result.removedFiles} 个封面文件（${formatBytes(result.removedBytes)}）。`);
    });
  };

  const retryMissingArtwork = () =>
    void run("retry-missing", async () => {
      const result = await backend.cacheRetryMissing();
      setCache(result.snapshot);
      setNotice(`已重置 ${result.removedFiles} 个缺图标记，将在下次浏览时重新尝试。`);
    });

  const totalTracks = useMemo(() => roots.reduce((total, root) => total + root.trackCount, 0), [roots]);
  const databaseWritable = diagnostics?.database.writable === true;
  const activeMigration = migration && migration.state !== "idle";
  const migrationProgress = migration && migration.discoveredTracks > 0
    ? Math.min(1, migration.importedTracks / migration.discoveredTracks)
    : migration?.state === "completed" ? 1 : 0;

  return (
    <div className="page page-library" data-testid="page-library">
      <header className="library-page__header">
        <div>
          <span className="eyebrow">PHOOBARIUM OWNED</span>
          <h1>媒体库</h1>
          <p>{totalTracks.toLocaleString("zh-CN")} 首曲目 · {roots.length} 个目录 · Phoobarium 管理索引与歌单</p>
        </div>
        <div className="library-page__header-actions">
          <span className={`health-chip health-chip--${status?.state ?? "unknown"}`}><i /> {status?.state === "ready" ? "私有后端已连接" : status?.state ?? "状态未知"}</span>
          <button className="primary-button primary-button--compact" disabled={busy !== null || !databaseWritable} title={databaseWritable ? undefined : "数据库处于只读降级状态"} onClick={() => void run("add-root", async () => {
            const root = await backend.libraryAddRoot();
            if (root) await backend.libraryRescan(root.id);
          }, undefined, true)}>
            <Icon name="plus" size={15} /> 添加目录
          </button>
        </div>
      </header>

      <div className="library-page__layout">
        <aside className="library-page__nav" aria-label="媒体库设置导航">
          <button className={activeTab === "roots" ? "is-active" : ""} onClick={() => playerActions.openLibraryTab("roots")}><Icon name="music" size={17} />媒体目录</button>
          <button className={activeTab === "scan" ? "is-active" : ""} onClick={() => playerActions.openLibraryTab("scan")}><Icon name="menu" size={17} />扫描与索引</button>
          <button className={activeTab === "migration" ? "is-active" : ""} onClick={() => playerActions.openLibraryTab("migration")}><Icon name="playlist" size={17} />从 foobar 迁移</button>
          <button className={activeTab === "cache" ? "is-active" : ""} onClick={() => playerActions.openLibraryTab("cache")}><Icon name="disc" size={17} />封面与歌词缓存</button>
          <button className={activeTab === "backend" ? "is-active" : ""} data-testid="library-backend-tab" onClick={() => playerActions.openLibraryTab("backend")}><Icon name="settings" size={17} />后端诊断</button>
        </aside>

        <main className="library-page__content">
          {(activeTab === "roots" || activeTab === "scan") && <section className="library-panel library-roots-panel">
            <div className="library-panel__heading">
              <div><span className="eyebrow">LIBRARY ROOTS</span><h2>媒体目录</h2><p>添加或管理媒体文件夹。Phoobarium 扫描并索引目录中的音频文件。</p></div>
              <span className="panel-count">{roots.length} 个目录</span>
            </div>
            <div className="library-root-table" role="table" aria-label="媒体目录">
              <div className="library-root-row library-root-row--head" role="row"><span>目录名称</span><span>状态</span><span>曲目数</span><span>上次扫描</span><span>操作</span></div>
              {roots.length === 0 && <div className="library-empty">还没有媒体目录。添加目录后，Phoobarium 会在后台扫描并持续监控变化。</div>}
              {roots.map((root) => (
                <div className="library-root-row" key={root.id} role="row">
                  <span className="library-root-row__name"><Icon name="music" size={19} /><b>{root.displayName}</b><small>{root.id === "browser-music" ? "本地媒体目录" : root.id}</small></span>
                  <span className={`root-status root-status--${root.state}`}><i />{rootStateLabel(root)}{root.lastError && <small>{root.lastError}</small>}</span>
                  <span>{root.trackCount.toLocaleString("zh-CN")}</span>
                  <span>{formatScanTime(root.lastScanAt)}</span>
                  <span className="library-root-row__actions">
                    <button disabled={busy !== null || !databaseWritable} onClick={() => void run(`scan-${root.id}`, () => backend.libraryRescan(root.id), undefined, true)}>扫描</button>
                    <button aria-label={`更多操作：${root.displayName}`} className="icon-button icon-button--quiet" disabled={busy !== null || !databaseWritable} onClick={async () => {
                      if (await confirmDialog(`移除“${root.displayName}”及其 Phoobarium 缓存条目？原文件不会删除。`, "移除媒体目录", "移除")) {
                        void run(`remove-${root.id}`, () => backend.libraryRemoveRoot(root.id), undefined, true);
                      }
                    }}><Icon name="more" size={16} /></button>
                  </span>
                </div>
              ))}
            </div>
            {roots.some((root) => root.state === "scanning" || root.state === "indexing") && (
              <div className="library-scan-progress"><span>正在校对媒体文件…</span><div className="progress-track"><i /></div><small>后台运行</small><button onClick={() => void refresh()}>刷新</button></div>
            )}
          </section>}

          {activeTab === "migration" && <section className="library-panel migration-panel">
            <div className="library-panel__heading">
              <div><span className="eyebrow">ONE-TIME IMPORT</span><h2>从旧 foobar2000 一次性迁移</h2><p>导入目录、曲目 / subsong 与歌单顺序。使用 staging 校验，不会修改旧 foobar。</p></div>
              <button className="secondary-button" disabled={busy !== null} onClick={inspectMigration}>{busy === "inspect" ? "检查中…" : "重新检查"}</button>
            </div>
            <div className="migration-source">
              <Icon name="settings" size={19} />
              <span><b>{inspection?.sourcePath ?? "E:\\foobaka\\foobar2000.exe"}</b><small>{inspection ? inspection.message : "等待检查旧 foobar2000 安装与媒体库"}</small></span>
              {inspection && <span className="migration-source__stats">{inspection.estimatedTrackCount ?? "—"} 首 · {inspection.playlistCount ?? "—"} 个歌单</span>}
            </div>
            <div className="migration-options">
              <label><input checked readOnly type="checkbox" />媒体目录<small>导入旧 foobar 的媒体文件夹</small></label>
              <label><input checked readOnly type="checkbox" />曲目 / subsong<small>保留曲目信息、subsong 索引与标签</small></label>
                      <label><input checked readOnly type="checkbox" />播放列表顺序<small>合并到现有 Phoobarium 歌单</small></label>
            </div>
            {activeMigration && migration && (
              <div className="migration-status-row"><span><b>{migrationLabel[migration.state]}</b><small>{migration.phase}</small></span><div className="progress-track"><i style={{ width: `${migrationProgress * 100}%` }} /></div><span>{migration.importedTracks.toLocaleString("zh-CN")} / {migration.discoveredTracks.toLocaleString("zh-CN")} 首</span>{migration.cancellable && migration.id && <button className="secondary-button" onClick={() => void run("cancel-migration", () => backend.migrationCancel(migration.id!))}>取消</button>}</div>
            )}
            <div className="migration-panel__footer"><span><Icon name="settings" size={15} /> 使用 staging 验证 · 不会修改旧 foobar</span><button className="primary-button primary-button--compact" disabled={busy !== null || !databaseWritable || (inspection !== null && !inspection.available)} onClick={startMigration}>{busy === "migration" ? "开始导入…" : "确认并开始导入"}</button></div>
          </section>}

          {activeTab === "cache" && <section className="library-panel">
            <div className="library-panel__heading"><div><span className="eyebrow">LOCAL CACHE</span><h2>封面与歌词缓存</h2><p>展示真实缓存与覆盖状态；安全操作只触碰可再生成的封面数据。</p></div></div>
            <div className="backend-health__details">
              <span><b>封面缓存</b><small>{cache ? `${cache.artworkFiles.toLocaleString("zh-CN")} 个 · ${formatBytes(cache.artworkBytes)}` : "读取中…"}</small></span>
              <span><b>缺图标记</b><small>{cache?.missingMarkers.toLocaleString("zh-CN") ?? "—"}</small></span>
              <span><b>歌词覆盖率</b><small>{cache ? `${cache.lyricsTracks.toLocaleString("zh-CN")} / ${cache.totalTracks.toLocaleString("zh-CN")} · ${(cache.lyricsCoverage * 100).toFixed(1)}%` : "—"}</small></span>
              <span><b>遗留 staging</b><small>{cache ? `${cache.stagingFiles.toLocaleString("zh-CN")} 个 · ${formatBytes(cache.stagingBytes)}` : "—"}</small></span>
            </div>
            <div className="backend-health__actions">
              <button className="secondary-button" disabled={busy !== null || !databaseWritable || !cache || cache.artworkFiles === 0} onClick={clearArtworkCache}>{busy === "clear-artwork" ? "清理中…" : "清理可再生成封面"}</button>
              <button className="secondary-button" disabled={busy !== null || !databaseWritable || !cache || cache.missingMarkers === 0} onClick={retryMissingArtwork}>{busy === "retry-missing" ? "处理中…" : "重试缺图"}</button>
            </div>
            {!databaseWritable && <div className="library-empty">数据库 quick_check 未通过或当前不可写；缓存修改已禁用，原数据库不会被重建或覆盖。</div>}
          </section>}

          {activeTab === "backend" && <section className="library-panel backend-health-panel">
            <div className="library-panel__heading"><div><span className="eyebrow">PRIVATE PLAYBACK ENGINE</span><h2>后端健康状态</h2><p>Phoobarium 管理媒体库、歌单、队列、搜索、封面和歌词；foobar 仅作为隐藏播放内核。</p></div><span className={`health-chip health-chip--${status?.state ?? "unknown"}`}><i /> {status?.state ?? "unknown"}</span></div>
            <div className="backend-health__details">
              <span><b>数据库</b><small>{diagnostics ? `${diagnostics.database.state} · quick_check: ${diagnostics.database.quickCheck}` : "读取中…"}</small></span>
              <span><b>数据库模式</b><small>{diagnostics?.database.writable ? "可写" : "只读降级"}</small></span>
              <span><b>foobar / Bridge</b><small>{diagnostics ? `${diagnostics.bridge.foobarVersion ?? diagnostics.backend.version ?? "—"} / ${diagnostics.bridge.bridgeVersion ?? "—"}` : "—"}</small></span>
              <span><b>进程 / 所有权</b><small>{status?.processId ?? "—"} · {status?.ownedProcess ? "Phoobarium 管理" : "外部启动"}</small></span>
              <span><b>恢复重试</b><small>{diagnostics?.retryCount ?? status?.retryAttempt ?? 0} 次</small></span>
              <span><b>最后规范同步</b><small>{formatScanTime(diagnostics?.lastCanonicalSync ?? null)}</small></span>
              <span><b>能力清单</b><small>{diagnostics?.capabilities.length ? diagnostics.capabilities.join(" · ") : "未协商能力"}</small></span>
              <span><b>数据库路径</b><small>{diagnostics?.database.path ?? "—"}</small></span>
            </div>
            {diagnostics?.scanErrors.length ? <div className="library-empty">扫描错误：{diagnostics.scanErrors.join("；")}</div> : null}
            {!databaseWritable && diagnostics && <div className="library-empty">数据库原件已保留，扫描与写入任务不会启动。请先从数据目录复制原件并查看日志；应用不会自动重建。</div>}
            <div className="backend-health__actions">
              <button className="secondary-button" disabled={busy !== null} onClick={() => void run("open-data", () => backend.diagnosticsOpenDirectory("data"))}>打开数据目录</button>
              <button className="secondary-button" disabled={busy !== null} onClick={() => void run("open-logs", () => backend.diagnosticsOpenDirectory("logs"))}>打开日志目录</button>
              {status?.state === "uninstalled" ? (
                <button className="primary-button primary-button--compact" disabled={busy !== null} onClick={installBackend}>{busy === "install" ? "正在安装…" : "一键安装后端"}</button>
              ) : (
                <>
                  <button className="secondary-button" disabled={busy !== null} onClick={() => void run("restart", () => backend.backendRestart())}>重启</button>
                  <button className="secondary-button" disabled={busy !== null} onClick={() => void run("repair", () => backend.backendRepair())}>修复 Bridge</button>
                </>
              )}
            </div>
          </section>}
        </main>
      </div>
      {notice && <div className="page-notice" role="status">{notice}</div>}
    </div>
  );
}
