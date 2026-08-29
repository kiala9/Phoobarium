---
decision_id: D-SHELL-01
status: accepted
source: _ACTIVE.md 活跃决策段归档（trigger: section_100，2026-08-12）
references:
  - discussions/02-library-ux-reliability/README.md
  - discussions/2026-08-02-memory-governor.md
---

# 2026-08 上旬壳层与交互修复集

## Context

日用可靠性 Pass 尾声的一批相互独立的小决策：本地歌词 sidecar、窗口拖拽降级、首页歌单速览小修、播放条按钮统一、e2e 修复与滚动记忆根修。实现分布于 commit `a4d743a`（2026-08-04 checkpoint）与 `f781634`（2026-08-07），部分随后续工作区改动完善。2026-08-12 因活跃决策段满（13/8）自 `_ACTIVE.md` 归档，原文无损迁移。

## 已归档决策（原文迁自 _ACTIVE.md，2026-08-12 归档）

- 2026-08-06：本地歌词读取须先把 Bridge 的 `file://` 媒体位置转换为本地路径；`.lrc/.txt` 的大小与修改时间并入对应音频的扫描指纹，使 sidecar 新增、修改、删除都只触发目标歌曲重检。旧缓存缺歌词时由 `get_lyrics` 按需读取并回填数据库，不做全库歌词预读。实现见 `src-tauri/src/lyrics.rs`、`src-tauri/src/scanner.rs`、`src-tauri/src/commands.rs`。
- 2026-08-06：横向拖拽窗口卡顿按「拖拽期间降级」治理：新增 `src/services/windowResizeFlag.ts`，仅在窗口**宽度**变化时置 `<html data-window-resizing>`、停手 160ms 后移除；CSS 在该标记下全局关 transition 并撤掉 titlebar/sidebar/now-playing/drawer 等大面 backdrop-filter（纵向拖拽不置标记、不降级）。同批修复最小窗口标题栏重叠：居中搜索框从 absolute 定位（与右簇几何脱钩）改为 flex 流内元素，`width: min(44vw, 690px)` + `min-width: 150px` + `margin-inline: auto`，由 flex gap 与 shrink 结构性保证与 Phoobarium 按钮边缘 ≥8px（1100/1280/1440/1920 四宽度 + 聚焦态探针断言通过）；≤1180px 隐藏 `Ctrl K` kbd。
- 2026-08-06：首页歌单速览四点小修：点击卡片改为跳转歌单详情页（`openPlaylist`，图标换 chevron-right，不再直接播放）；小尺寸封面 label 字号从 clamp 上限 14px 收到固定 10px；`.curated-item` 横向 padding 从 0 改 6px，选中蓝 tag 不再被缩略图压住；侧栏歌单 5px 色点加 3.5px 左右边距，与 12px 心形图标同槽宽，歌单名左缘对齐。
- 2026-08-06：播放条右簇「换一批」与队列/歌词统一为 quiet `tool-button--label`：拆掉了渐变 pill + 分裂 caret 的 `.heartbeat-control` 结构，改为单按钮 + hover 触发选单（200ms 延迟关闭、指针入菜单保持、ArrowDown 键盘可开）；active/loading 只留粉色文字标识，紧凑断点下与队列/歌词同步塌成纯图标，全屏与最小窗口外观由此一致。`MenuSurface` 新增可选 `onPointerEnter/onPointerLeave` 转发。实现见 `src/components/player/NowPlaying.tsx`、`src/components/ui/MenuSurface.tsx`、`src/App.css`。
- 2026-08-06：e2e 四连修：①资料库标题模糊切片按 Batch 2B 契约补回 `backdrop-filter: blur(14px)`（`.library-header::before`，并纳入 resize 降级清单）；②**滚动记忆 cleanup 损坏**根修——`useScrollViewMemory` 的 effect cleanup 在 React 提交新页后才跑，持久的 `.content-scroll` 已被浏览器钳到 scrollTop≈0，cleanup 把损坏值覆盖到上一页的记忆 key；改为 scroll 处理器同步记 live offset，cleanup 不再读 DOM，仅在存在未保存的滚动时用 live ref 补 anchorless 记忆（`useScrollViewMemory.ts`）；③442 busy 态测试改 MutationObserver 时间线观察（MRU 后 busy 窗口仅 ~146ms，poll 必错过）；④548 测试选择器对含引号的 JSON contextId 做转义。同批：`pnpm test:visual:update` 重基线 9 张快照（lyrics 状态旧漂移转正）。全量 e2e 69 过、visual 9 过。
