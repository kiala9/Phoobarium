---
decision_id: D-RESUME-01
status: accepted
source: _ACTIVE.md 活跃决策段归档（trigger: section_100，2026-08-12）
references:
  - discussions/02-library-ux-reliability/README.md
---

# “继续播放”队列上下文与 MRU 栈

## Context

“继续播放”功能经 2026-08-05 至 08-07 三轮迭代定型：先确立最近 5 个稳定队列上下文的建立/冻结/恢复完整规格，再把列表行为收紧为严格 MRU 栈。实现已由 commit `f781634`（2026-08-07，feat: rework continue-playing as MRU stack and harden shell UI）落地。相关的「中间态串数据」根因修复（后端读路径三层修复）因存在已知残留备查项，仍保留在 `_ACTIVE.md` 活跃决策段。

## 已归档决策（原文迁自 _ACTIVE.md，2026-08-12 归档）

- 2026-08-05：“继续播放”保存最近 5 个稳定队列上下文；仅整队列建立/重建和有序退出时 checkpoint，同来源更新并置顶，队内切歌与“换一批”不改变上下文身份。切换/重建前必须先将仍在 DB 队列中的心动扩展尾部冻结到旧上下文，再允许新队列覆盖；恢复已有上下文时跳过“当前歌 + 30 首”的首次心动播种，严格复用完整快照，临近尾部后仍可正常续填。首页播放态按上下文 ID 而非锚点歌曲 ID 判定；切换历史上下文时目标行立即显示电平柱、明确的切换文案和流动进度轨，直到后端接受队列、seek 收敛且新曲目/上下文状态完成前端提交后才在下一帧收起（12 秒仅作异常兜底），完成前压暗其他行并阻止重复切换。当前队列及历史上下文都可按原顺序（含重复曲目）一键转为持久歌单，历史项支持单独移除。2 秒进度写入仍只更新最后会话与听歌统计；启动恢复、轻量最小化及封面/DOM/位图预算约束保持不变。实现见 `src-tauri/src/db.rs`、`src-tauri/src/commands.rs`、`src/pages/HomePage.tsx`、`src/components/drawers/QueueDrawer.tsx`。
- 2026-08-06：“继续播放”列表改为严格 MRU 栈：激活（点击/新开播/观测到播放身份）是唯一重排，仅把该项置顶；backend snapshot（进度 tick/暂停 flush/history-changed）只按 contextId 原地更新字段，不重排、不删缺失行、不追加未知行，双胞胎 id 原地换槽；硬 cap 5，第 6 个挤出队尾；loading 仅在 backend snapshot 含该 contextId 时由 patch 清除。成员变动只剩：激活插入、冷启动填充、用户移除/清除、MRU 挤出。实现见 `src/lib/resumeListModel.ts`、`src/hooks/useResumeList.ts`，验收测试见 `tests/unit/resume-list-model.test.ts`。
