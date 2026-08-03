---
decision_id: D-MEM-01
status: accepted
source_streaming_file: streaming/2026-08-02-memory-governor.md
references:
  - discussions/02-library-ux-reliability/README.md
---

# WebView2 内存治理与模糊效果预算

## Context

用户实测应用启动约 200 MB，浏览后冲上 1700 MB 且只涨不回（回落仅到 ~1600 MB）；`scripts/measure-memory.ps1` 基线快照达 2185 MB / 6 个 WebView2 进程。曲库 5000+ 首，滚动本质是每张封面走"取图→解码→GPU 纹理"，回收速度追不上产速。用户硬指标：峰值 ≤400 MB、常态 100–200 MB。根因链四条：① `artwork.rs` 封面响应 `Cache-Control: max-age=86400` 放任 WebView2 内存缓存与解码位图按日累积；② 多处 `backdrop-filter` 叠加滚动/动画内容造成 GPU 合成表面 churn（`debug.log` 的 SharedImageManager 报错佐证）；③ `LiquidCanvas` WebGL rAF 无焦点/可见性门控；④ 前端缓存只有容量上限、无内存压力主动收缩。Chromium 不主动归还内存，且 `window.hide()` 不改变 WebView2 控制器可见性，后台页 purge 从不触发，故策略为压峰值 + 主动回收，不承诺回到 200 MB。另查明：此前全部读数均为 `tauri dev` 读数（vite 未压缩 + sourcemap + react-refresh；tauri 2.11 build.rs 以 `dev = !custom_protocol` 决定产物形态），属工具链固有开销。

## Decision

采用完整内存治理回路（方案 A）并迭代至真休眠 + 常开视口窗口：

1. **缓存策略**：封面缓存头 86400 → no-store → `max-age=300`（GPU 硬顶 + 回收环兜底下吃"来回滚"场景）；专辑/艺人 `artworkUrl` 从列表 payload 直传 `CoverArt`（尺寸后缀重写）。
2. **前端 governor**（`src/services/memoryGovernor.ts`）：三档压力 normal/elevated/critical 带滞回，阈值 elevated 250 / critical 320 MB，采样 2s；critical 清空封面 LRU；hidden 立即 critical trim 且跳过采样。
3. **常开视口窗口（实时 purge）**：IntersectionObserver rootMargin 300px，封面出窗即摘 src、回窗重解码（128px WebP 1-3ms/张），hero 封面豁免；网格封面 256→128px、CoverArt LRU 192/96、overscan 1、请求延迟 150ms、unmount 即取消。
4. **Rust 侧**：sysinfo 每 10s 汇总 WebView2 working set（载荷 `{webview,host,backend}_mb`）；驻留/最小化时 `SetIsVisible(false)` + `TrySuspend(null handler)` + `MemoryUsageTargetLevel(LOW)`，恢复时 `Resume` + `NORMAL`（`WindowEvent::Resized` 驱动，`MAIN_WEBVIEW_SUSPENDED` AtomicBool 防重入）；驻留期间禁 emit/eval，每 60s native `EmptyWorkingSet`；可见态 webview ≥250MB 每 10s 挤压、critical 每 20s 再加 governor trim；新增 `memory_reclaim` 命令，换页时 purge。
5. **浏览器参数**：单渲染进程 + GPU 预算硬顶 256 MB + 关站点隔离 + 关 HTTP 磁盘缓存。
6. **模糊回归**：titlebar/sidebar/now-playing 主模糊以 18px 保守半径恢复，glass-button 永久去模糊；CSS 两级降级（elevated 缩半径、critical 换实色）。遵守 Batch 2B 契约：不拆模糊条带、只调半径、不加常驻合成提示。
7. **度量基准**：评价指标以生产构建为准（`cargo build --release --features tauri/custom-protocol`），dev 模式读数不作依据。

## Rationale

生产构建实测（同探针同滚动，真实 5000 首曲库）：dev 模式 12 进程、启动 WS 697 / commit 638、滚动峰值 WS 973 / commit 1296；生产模式 6 进程、启动 WS 447 / commit 507、滚动全程 WS 445-517 基本平台、commit ≤752 无棘轮。最小化 30s 后（Resized 触发 TrySuspend + 60s native 挤压）webviewWS 330→11.9MB，总量 90-100MB 并维持；驻留 commit 仍 ~572MB（EmptyWorkingSet 不动 commit，为已知边界）。结论：400 上限对安装版可见态基本成立（450-520 略超，可由 GPU 预算 256→128 再压）；100-200 常态在驻留态已超额达成；dev 模式高读数属工具链固有开销。JS 堆全程恒定 9.5MB（无 JS 泄漏）；视口窗口生效（滚动后 30 张封面 12 张出窗摘 src），解码封面内存与视口大小成正比而不再随滚动距离增长。WebView2 多进程地板约 150–250 MB。

## Alternatives considered

- **轻量版（纯前端代理信号定档）**：只用 JS heap 等代理信号，看不到任务管理器级真实数值，回收时机不可信；用户明确要求"更好的内存回收机制"。（^entry-20260802-02）
- **自实现 TrySuspendCompletedHandler COM 回调**：webview2-com 的 `_Impl` 是 sealed trait 强制用预置类型；直接 `TrySuspend(None)` 传 null handler 即可，结果从下轮采样可见。（^entry-20260802-05）
- **封面缓存头维持 max-age=86400**：放任 WebView2 内存资源缓存与解码位图缓存按日累积，为内存只涨不回根因链之首。（^entry-20260802-01）
