---
topic: WebView2 内存治理与模糊效果预算
started: 2026-08-02T23:20:00+08:00
status: archived
superseded_by: discussions/2026-08-02-memory-governor.md
last_entry: ^entry-20260802-11
---

^entry-20260802-01 [2026-08-02T23:20:00+08:00] 内存单调增长的根因链确认
  context: 用户实测应用启动约 200 MB，浏览后冲上 1700 MB 且回落只到 ~1600 MB，只涨不回，认为不可接受；实测快照（scripts/measure-memory.ps1 基线）达 2185 MB / 6 个 WebView2 进程。
  chosen: 根因链四条——① artwork.rs 封面响应 `Cache-Control: max-age=86400` 放任 WebView2 内存资源缓存与解码位图缓存按日累积；② 多处 backdrop-filter 叠加滚动/动画内容造成 GPU 合成表面 churn（debug.log SharedImageManager 报错佐证）；③ LiquidCanvas WebGL rAF 无焦点/可见性门控；④ 前端缓存（CoverArt LRU 等）只有容量上限、无内存压力主动收缩机制。Chromium 不主动归还内存，故策略为压峰值 + 主动回收，不承诺回到 200 MB。

^entry-20260802-02 [2026-08-02T23:25:00+08:00] 采用完整内存治理回路（方案 A）并让主模糊回归
  options: [轻量版（纯前端代理信号）, 完整回路（含 Rust sysinfo 真实采样）]
  chosen: 方案 A。封面缓存头改 `no-store`；新增 `src/services/memoryGovernor.ts` 三档压力（normal/elevated/critical，带滞回），写 `html[data-memory-pressure]` 并派发事件；critical 时清空封面 LRU 并对视口外封面摘 src（IntersectionObserver 滚回时恢复）；窗口 hidden 立即 critical trim；Rust 侧 sysinfo 每 30s 汇总 WebView2 working set 发 `memory-usage` 事件（elevated ≥900 MB / critical ≥1200 MB），最小化超 5 分钟 eval 触发 trim；CSS 两级降级（elevated 缩半径、critical 换实色），同时把 titlebar/sidebar/now-playing 主模糊以 18px 保守半径恢复，glass-button 小元件永久去模糊。遵守 Batch 2B 契约：不拆模糊条带、只调半径、不加常驻合成提示。
  rejected:
    - 轻量版: 只用 JS heap 等代理信号定档，看不到任务管理器级真实数值，回收时机不可信；用户明确要求"更好的内存回收机制"。

^entry-20260802-03 [2026-08-02T23:45:00+08:00] 硬指标 ≤400 MB / 常态 100–200 MB 与强制回收手段
  context: 用户实测上一版（仅前端修剪）"滚上去后静置降不下来"，并给出硬指标：峰值最多 400 MB，常态必须 100–200 MB。复盘发现上一版盲区：`window.hide()` 不改变 WebView2 控制器可见性，Chromium 的后台页 purge（解码缓存清退）从不触发；且 Chromium 分配器不归还内存，working set 只增不减。
  chosen: 四件硬手段——① `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`：单渲染进程 + GPU 预算硬顶 256 MB + 关站点隔离 + 关 HTTP 磁盘缓存；② 驻留时用 `with_webview` 拿 `ICoreWebView2Controller` 直接 `SetIsVisible(false)`，恢复时再 `true`，让页面进入真 hidden 启动 Chromium purge（休眠标签页路径）；③ 驻留期间每 60s eval 触发 governor critical trim + 对每个 WebView2 进程 `K32EmptyWorkingSet` 把 working set 挤到 standby（不是释放，是按需软缺页回载）；④ governor 阈值下调至 elevated 250 / critical 320 MB。已说明：WebView2 多进程地板约 150–250 MB，常态 100–200 需实测，可能只能逼近。

^entry-20260802-04 [2026-08-02T23:55:00+08:00] 入口降速 + 回收提速，对准 5000+ 曲库滚动场景
  context: 白屏经用户自行编译重启后恢复（非本轮改动引入）；用户反馈核心矛盾：回收速度追不上列表滚动的产速，曲库 5000+ 首。滚动本质是每张封面走一遍"取图→解码→GPU 纹理"，30s 采样 + 仅驻留回收的节奏追不上。
  chosen: 两侧同时加压——入口降速：网格封面 256→128px（单张解码内存 4×↓，视觉略软可接受）、CoverArt LRU 384/192→192/96、虚拟网格 overscan 2→1；回收提速：Rust 监控 30s→10s、governor 采样 5s→2s，且窗口可见时一旦总量过 critical(320MB) 也每 30s 强制 EmptyWorkingSet（此前仅驻留回收），直接压任务管理器读数。

^entry-20260802-05 [2026-08-03T01:50:00+08:00] fable5 复核通过，转向"控产量 + 真休眠"
  context: fable5（外部 agent）逐条诊断：JS trim 清的是 Promise<URL> 收据而非内存本体；驻留路径被监控自身的 10s emit/2s 采样持续唤醒；EmptyWorkingSet 只动 working set 不动 commit；主进程与 foobar 后端在度量盲区；缩略图解码无并发上限。主 session 逐条复核：除"SQLite 串行过同一把锁"已被 try_lock 缓解外全部属实（TrySuspend/MemoryUsageTargetLevel 在 webview2-com-sys 0.38.2 可用）。
  chosen: 按杠杆排序落地——P0 驻留真休眠：park 时 SetIsVisible(false)+TrySuspend(null handler)+MemoryUsageTargetLevel(LOW)，reveal 时 Resume+NORMAL；监控 parked 期间禁止 emit/eval 转纯 native 回收；governor hidden 跳过采样。P1 滚动限产：CoverArt 请求延迟 150ms、unmount 即取消，fling 零请求；配套在专辑候选链加一次 0ms 让跳修复兄弟卡共享竞态。P2 专辑/艺人 artworkUrl 从列表 payload 直传 CoverArt（尺寸后缀重写），已生成封面滚动零 invoke。P3 缓存头 no-store→max-age=300（GPU 硬顶+回收环兜底下吃"来回滚"场景）。P4 度量补盲：监控汇总 host+子进程后端、载荷改 {webview,host,backend}_mb；measure-memory.ps1 v2 三列分记 WS+commit；缩略图解码加 Semaphore(2)。
  rejected:
    - 自实现 TrySuspendCompletedHandler COM 回调: webview2-com 的 _Impl 是 sealed trait 强制用预置类型；直接 TrySuspend(None) 传 null handler 即可，结果从下轮采样可见。

^entry-20260802-06 [2026-08-03T02:05:00+08:00] 最小化未接真休眠是 400 平台期的根因
  context: 用户实测：专辑+艺人两页各完整滚一遍峰值 500+，最小化 idle 十分钟仍 ~400。根因定位：真休眠（SetIsVisible(false)+TrySuspend+LOW）只接了"关闭→托盘"与托盘菜单两条路径；最小化只走每 60s EmptyWorkingSet——渲染进程没 suspend、控制器没隐藏、Chromium 后台 purge 不启动，挤出去的 working set 页被活着的渲染器（governor 2s 采样、频谱 1s 轮询）立刻 fault 回来，形成 400 平台期。
  chosen: `WindowEvent::Resized` 驱动休眠切换：最小化→立即 TrySuspend 全套，恢复→立即 Resume+SetIsVisible(true)；`MAIN_WEBVIEW_SUSPENDED` AtomicBool 保证只在状态跃迁时切换，托盘 park/reveal 路径同步维护该标志。可见态 critical 回收节拍 30s→20s 补偿滚动峰值。

^entry-20260802-07 [2026-08-03T08:20:00+08:00] 浏览缓存改为常开视口窗口（实时 purge）
  context: 用户提出浏览缓存应该实时 purge：只预留一个窗口、超出即清，并判断"缓存对速度和效率提升比较有限"。此前视口外摘 src 机制只在 critical 压力时触发。
  chosen: 采纳并落地为常开视口窗口——IntersectionObserver rootMargin 300px，封面出窗即摘 src 释放解码位图，回窗时从 max-age=300 的短期内存缓存重解码挂上；解码封面内存与视口大小成正比而不再随滚动距离增长。hero 封面豁免（防首页闪烁）；governor 移除冗余的 release-artwork 派发（critical 仍清空请求 LRU）。代价：回滚偶发重解码，本地 128px WebP 仅 1-3ms/张可接受。实施前先 commit fffbe68 做还原点（用户要求，改动有破坏性）。

^entry-20260802-08 [2026-08-03T09:30:00+08:00] CDP 归因探针：窗口生效、堆平稳，dev 模式膨胀是主嫌
  context: 用户质疑增长仍快、无平台期、换页不 purge。用隔离模式起真实应用（真实 5000 首曲库）+ remote-debugging 驱动滚动实测：视口窗口确认生效（滚动后 30 张封面中 12 张出窗被摘 src）；JS 堆全程恒定 9.5MB（无 JS 泄漏）；但进程内存滚动约一分钟 WS 697→973 MB、commit 638→1214 MB；共 12 个 WebView2 进程（--renderer-process-limit 只限渲染进程，utility/GPU 不受影响）。
  chosen: 关键归因——commit 增长主体在原生侧且与 dev 模式强相关（vite 未压缩模块+sourcemap+debug 构建），用户此前全部读数（1700/2185/500+）很可能都是 `tauri dev` 的读数，"初始 200"是已安装发布版的记忆；以 release 构建复测同一探针作判定。同时落地两件：可见态钳制（webview ≥250MB 即每 10s EmptyWorkingSet，critical 再加 governor trim）；换页 purge（新增 `memory_reclaim` Tauri 命令，App.tsx 在 activePage 变化时调用，趁上一页封面刚 unmount 把表面页挤出）。

^entry-20260802-09 [2026-08-03T09:45:00+08:00] 生产构建实证：滚动有顶、驻留 90-100MB，dev 模式是读数幻觉主因
  context: 探针发现 release exe 仍加载 localhost:1420 的 vite 开发管线。根因：tauri 2.11 的 `custom-protocol` 不在默认 feature 中，其 build.rs 以 `dev = !custom_protocol` 决定产物形态；`tauri build`（NSIS 包）由 CLI 注入该 feature 走嵌入产物，而 `cargo build`/`tauri dev` 全部编译为 dev 模式（vite 未压缩+sourcemap+react-refresh）。用户此前全部读数都是 dev 模式。
  chosen: 以 `cargo build --release --features tauri/custom-protocol` 出真·生产构建复测（页面 http://tauri.localhost + 压缩产物）。实测对比（同探针同滚动）：dev——12 进程、启动 WS 697/commit 638、滚动峰值 WS 973/commit 1296；生产——6 进程、启动 WS 447/commit 507、滚动全程 WS 445-517 基本平台、commit ≤752 无棘轮；最小化 30s 后（Resized 触发 TrySuspend + 60s native 挤压）webviewWS 330→11.9MB，总量 90-100MB 并维持。驻留 commit 仍 ~572MB（EmptyWorkingSet 不动 commit，为已知边界）。结论：400 上限对安装版在可见态基本成立（450-520 略超，可由 GPU 预算 256→128 再压）；100-200 常态在驻留态已超额达成；dev 模式高读数属工具链固有开销，评价指标应以生产构建为准。

^entry-20260802-10 [2026-08-03T21:40:00+08:00] 底栏封面与专辑不同步：真实 albumId 未传到播放栏
  context: 用户实测发现：专辑详情页行内封面正常，但底栏"正在播放"封面是生成占位图。根因：生产环境 wire track 无 albumId（db.rs Track 无此列），`toLibraryTrack` 合成 `album-title:*` 键；专辑详情页行用真实 `BackendAlbum.id`（=MIN(track_id)），两套键不共享候选链；播放栏 track 无 `albumArtworkTrackIds`（Rust 从不发送该字段）且封面嵌在同专辑其他曲上 → track-only 链解析为 missing。非本轮内存改动引入，属既有缺陷在专辑上下文播放时显现。
  chosen: `NowPlaying` 在 `source?.type === "album"` 时改用 source 携带的真实 albumId（playerStore 已有该状态）喂给 CoverArt，命中详情页已解析的共享封面条目；其他来源维持合成键（与歌曲页行共享宇宙）。

^entry-20260802-11 [2026-08-03T22:00:00+08:00] 整合入 discussions/2026-08-02-memory-governor.md
