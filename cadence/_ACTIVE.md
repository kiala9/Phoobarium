# Cadence 活跃内容

_本文件承载当前活跃的决策、待决、TODO、最近讨论。硬上限 60 行 / ~1800 tokens。_
_与 `_INDEX.md`（纯索引）分工：_INDEX.md 稳定少变，本文件动态高频。_

## 当前活跃决策
_"一行摘要 + pointer"。超过 8 条时最老的移到对应 discussion 文档。上限 8 条。_

- 2026-08-01：应用标题栏统一显示 `Foobaka / 当前页`，移除原位置重复的 `资料库 / 当前页`；实现见 `src/components/layout/TitleBar.tsx`。
- 2026-08-02：首页“正在播放”采用居中上下展开的实时双向频谱；沿用用户选定稿的形态、宽度、密度与位置，仅将蓝紫改为中性白色，不加第二 accent。定稿见 `docs/design-redesign/2026-08-02-realtime-spectrum-selected/README.md`。
- 2026-08-02：首页 hero 的进度轨继续铺满可用宽度，只将时长数字内收到约 72%；元数据列与频谱列固定分工，长标题单行省略。最终规格见 `discussions/2026-08-02-home-now-playing-layout.md`。
- 2026-08-02：资料库 UX 可靠性问题按六个可独立验收批次推进：抽屉收起与诚实文案 → 15 秒浏览记忆 → 多艺人身份 → 专辑级封面 → 播放历史 → 数据驱动首页；规格见 `discussions/02-library-ux-reliability/README.md`。
- 2026-08-04：“继续播放”上下文仅在整队列建立/重建和有序退出时 checkpoint；2 秒进度写入只更新最后会话与听歌统计，队内切歌及“换一批”不得替换上下文。启动期无曲目的 Bridge `stopped` 快照不得覆盖数据库兜底；恢复后 seek 使用一次性有限退避，seek 暂不可用不回滚已启动的播放。首页复用歌单页的动态封面；普通最小化轻量保活页面，托盘隐藏继续深度回收，且不扩大封面/DOM/位图预算。实现见 `src-tauri/src/db.rs`、`src/App.tsx`、`src/store/playerStore.ts`、`src/pages/HomePage.tsx`、`src-tauri/src/lib.rs`。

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
