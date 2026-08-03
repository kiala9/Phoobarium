# Cadence 活跃内容

_本文件承载当前活跃的决策、待决、TODO、最近讨论。硬上限 60 行 / ~1800 tokens。_
_与 `_INDEX.md`（纯索引）分工：_INDEX.md 稳定少变，本文件动态高频。_

## 当前活跃决策
_"一行摘要 + pointer"。超过 8 条时最老的移到对应 discussion 文档。上限 8 条。_

- 2026-08-01：应用标题栏统一显示 `Foobaka / 当前页`，移除原位置重复的 `资料库 / 当前页`；实现见 `src/components/layout/TitleBar.tsx`。
- 2026-08-02：首页“正在播放”采用居中上下展开的实时双向频谱；沿用用户选定稿的形态、宽度、密度与位置，仅将蓝紫改为中性白色，不加第二 accent。定稿见 `docs/design-redesign/2026-08-02-realtime-spectrum-selected/README.md`。
- 2026-08-02：首页 hero 的进度轨继续铺满可用宽度，只将时长数字内收到约 72%；元数据列与频谱列固定分工，长标题单行省略。最终规格见 `streaming/2026-08-02-home-now-playing-layout.md#^entry-20260802-03`。
- 2026-08-02：资料库 UX 可靠性问题按六个可独立验收批次推进：抽屉收起与诚实文案 → 15 秒浏览记忆 → 多艺人身份 → 专辑级封面 → 播放历史 → 数据驱动首页；规格见 `discussions/02-library-ux-reliability/README.md`。
- 2026-08-02：内存治理采用完整回路（方案 A）：封面缓存头改 `no-store`、前端三档 `memoryGovernor`（normal/elevated/critical 带滞回）、Rust sysinfo 每 30s 上报 WebView2 working set、CSS 两级模糊降级；titlebar/sidebar/now-playing 主模糊以 18px 保守半径恢复。规格见 `streaming/2026-08-02-memory-governor.md#^entry-20260802-02`。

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

<!-- 硬上限 60 行 / ~1800 tokens。超出时触发补救流程（详见 _CONVENTIONS.md 的记录协议节）。 -->
