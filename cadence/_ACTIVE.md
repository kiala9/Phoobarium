# Cadence 活跃内容

_本文件承载当前活跃的决策、待决、TODO、最近讨论。硬上限 60 行 / ~1800 tokens。_
_与 `_INDEX.md`（纯索引）分工：_INDEX.md 稳定少变，本文件动态高频。_

## 当前活跃决策
_"一行摘要 + pointer"。超过 8 条时最老的移到对应 discussion 文档。上限 8 条。_

- 2026-08-01：应用标题栏统一显示 `Foobaka / 当前页`，移除原位置重复的 `资料库 / 当前页`；实现见 `src/components/layout/TitleBar.tsx`。
- 2026-08-02：首页“正在播放”采用居中上下展开的实时双向频谱；沿用用户选定稿的形态、宽度、密度与位置，仅将蓝紫改为中性白色，不加第二 accent。定稿见 `docs/design-redesign/2026-08-02-realtime-spectrum-selected/README.md`。
- 2026-08-02：首页 hero 的进度轨继续铺满可用宽度，只将时长数字内收到约 72%；元数据列与频谱列固定分工，长标题单行省略。最终规格见 `discussions/2026-08-02-home-now-playing-layout.md`。
- 2026-08-02：资料库 UX 可靠性问题按六个可独立验收批次推进：抽屉收起与诚实文案 → 15 秒浏览记忆 → 多艺人身份 → 专辑级封面 → 播放历史 → 数据驱动首页；规格见 `discussions/02-library-ux-reliability/README.md`。
- 2026-08-05：“继续播放”保存最近 5 个稳定队列上下文；仅整队列建立/重建和有序退出时 checkpoint，同来源更新并置顶，队内切歌与“换一批”不改变上下文身份。切换/重建前必须先将仍在 DB 队列中的心动扩展尾部冻结到旧上下文，再允许新队列覆盖；恢复已有上下文时跳过“当前歌 + 30 首”的首次心动播种，严格复用完整快照，临近尾部后仍可正常续填。首页播放态按上下文 ID 而非锚点歌曲 ID 判定；切换历史上下文时目标行立即显示电平柱、明确的切换文案和流动进度轨，直到后端接受队列、seek 收敛且新曲目/上下文状态完成前端提交后才在下一帧收起（12 秒仅作异常兜底），完成前压暗其他行并阻止重复切换。当前队列及历史上下文都可按原顺序（含重复曲目）一键转为持久歌单，历史项支持单独移除。2 秒进度写入仍只更新最后会话与听歌统计；启动恢复、轻量最小化及封面/DOM/位图预算约束保持不变。实现见 `src-tauri/src/db.rs`、`src-tauri/src/commands.rs`、`src/pages/HomePage.tsx`、`src/components/drawers/QueueDrawer.tsx`。
- 2026-08-06：本地歌词读取须先把 Bridge 的 `file://` 媒体位置转换为本地路径；`.lrc/.txt` 的大小与修改时间并入对应音频的扫描指纹，使 sidecar 新增、修改、删除都只触发目标歌曲重检。旧缓存缺歌词时由 `get_lyrics` 按需读取并回填数据库，不做全库歌词预读。实现见 `src-tauri/src/lyrics.rs`、`src-tauri/src/scanner.rs`、`src-tauri/src/commands.rs`。
- 2026-08-06：横向拖拽窗口卡顿按「拖拽期间降级」治理：新增 `src/services/windowResizeFlag.ts`，仅在窗口**宽度**变化时置 `<html data-window-resizing>`、停手 160ms 后移除；CSS 在该标记下全局关 transition 并撤掉 titlebar/sidebar/now-playing/drawer 等大面 backdrop-filter（纵向拖拽不置标记、不降级）。同批修复最小窗口标题栏重叠：居中搜索框从 absolute 定位（与右簇几何脱钩）改为 flex 流内元素，`width: min(44vw, 690px)` + `min-width: 150px` + `margin-inline: auto`，由 flex gap 与 shrink 结构性保证与 Phoobarium 按钮边缘 ≥8px（1100/1280/1440/1920 四宽度 + 聚焦态探针断言通过）；≤1180px 隐藏 `Ctrl K` kbd。
- 2026-08-06：首页歌单速览四点小修：点击卡片改为跳转歌单详情页（`openPlaylist`，图标换 chevron-right，不再直接播放）；小尺寸封面 label 字号从 clamp 上限 14px 收到固定 10px；`.curated-item` 横向 padding 从 0 改 6px，选中蓝 tag 不再被缩略图压住；侧栏歌单 5px 色点加 3.5px 左右边距，与 12px 心形图标同槽宽，歌单名左缘对齐。
- 2026-08-06：播放条右簇「换一批」与队列/歌词统一为 quiet `tool-button--label`：拆掉了渐变 pill + 分裂 caret 的 `.heartbeat-control` 结构，改为单按钮 + hover 触发选单（200ms 延迟关闭、指针入菜单保持、ArrowDown 键盘可开）；active/loading 只留粉色文字标识，紧凑断点下与队列/歌词同步塌成纯图标，全屏与最小窗口外观由此一致。`MenuSurface` 新增可选 `onPointerEnter/onPointerLeave` 转发。实现见 `src/components/player/NowPlaying.tsx`、`src/components/ui/MenuSurface.tsx`、`src/App.css`。
- 2026-08-06：e2e 四连修：①资料库标题模糊切片按 Batch 2B 契约补回 `backdrop-filter: blur(14px)`（`.library-header::before`，并纳入 resize 降级清单）；②**滚动记忆 cleanup 损坏**根修——`useScrollViewMemory` 的 effect cleanup 在 React 提交新页后才跑，持久的 `.content-scroll` 已被浏览器钳到 scrollTop≈0，cleanup 把损坏值覆盖到上一页的记忆 key；改为 scroll 处理器同步记 live offset，cleanup 不再读 DOM，仅在存在未保存的滚动时用 live ref 补 anchorless 记忆（`useScrollViewMemory.ts`）；③442 busy 态测试改 MutationObserver 时间线观察（MRU 后 busy 窗口仅 ~146ms，poll 必错过）；④548 测试选择器对含引号的 JSON contextId 做转义。同批：`pnpm test:visual:update` 重基线 9 张快照（lyrics 状态旧漂移转正）。全量 e2e 69 过、visual 9 过。
- 2026-08-06：“继续播放”列表改为严格 MRU 栈：激活（点击/新开播/观测到播放身份）是唯一重排，仅把该项置顶；backend snapshot（进度 tick/暂停 flush/history-changed）只按 contextId 原地更新字段，不重排、不删缺失行、不追加未知行，双胞胎 id 原地换槽；硬 cap 5，第 6 个挤出队尾；loading 仅在 backend snapshot 含该 contextId 时由 patch 清除。成员变动只剩：激活插入、冷启动填充、用户移除/清除、MRU 挤出。实现见 `src/lib/resumeListModel.ts`、`src/hooks/useResumeList.ts`，验收测试见 `tests/unit/resume-list-model.test.ts`。
- 2026-08-06：继续播放「中间态串数据」（A 行显示 B 上下文曲目/首数/封面，暂停+刷新才恢复）根因在后端读路径：`playback_last_session.context_id` 由持久化 active-context 标记盲盖，不经 `player_play_context` 的播放（Bridge 接管等）使标记过期，`list_playback_resume` 的 last-session 合并就把 live 数据并进错误的行。修复三层：①进度写携带 source 时按双胞胎归并/铸 id 规则让标记自愈（`db.rs record_playback_progress`）；②last-session 合并加作用域——双方队列到 live 曲目为止前缀一致才合并（`resume_session_belongs_to_context`）；③前端 explicit source 不含 currentTrack 时延迟 establish（`shouldDeferEstablish`），12s 后端未接受则删除被拒绝的 provisional。已知代价：live 曲目进入心动新尾时 active 行暂显建立时锚点，freeze 后自愈。已知残留：`playContextWithSourceRecovery` 用原 contextId + fallback source 交叉写（罕见，备查）。

## 待决清单
_尚未解决、需要后续处理的开放问题。上限 10 条。_

（暂无）

## TODO
_需要执行的明确任务（非决策）。上限 10 条。_

（暂无）

## 最近讨论（近 14 天）
_最近 14 天的讨论记录摘要。超过 14 天自动移到 _INDEX-HISTORY.md。上限 5 行。_

| 日期 | 主题 | 结论摘要 | 相关文档 |
| --- | --- | --- | --- |
| 2026-08-02 | 内存治理 | 方案 A 完整回路 + 真休眠 + 视口窗口 purge；生产构建峰值 445-517MB、驻留 90-100MB；以生产构建为度量基准 | `discussions/2026-08-02-memory-governor.md` |

<!-- 硬上限 60 行 / ~1800 tokens。超出时触发补救流程（详见 _CONVENTIONS.md 的记录协议节）。 -->
