# Cadence 索引

_本文件是 cadence 工作流的轻量入口（纯索引），Claude 每次进入讨论时读取。硬上限 30 行 / < 800 tokens。_
_活跃内容（决策、待决、TODO、最近讨论）在 `_ACTIVE.md`。_

## 项目简述
_一句话定位 + 目标用户 + 已知硬约束。上限 10 行。_

- 项目是：Phoobarium（原名 Foobaka）——Tauri + foobar2000 bridge 的 Windows 本地音乐播放器，当前主叙事为“懂你”推荐与全局音乐 Assistant。
- 给谁用：重视本地曲库的个人用户；发行形态为免费开源。
- 已知硬约束：本地优先（前端 CSP 禁外网，云端能力须显式授权且仅限窄场景）；主进程驻留内存红线 ~90-100MB（模型推理/索引一律独立 sidecar 进程）；音乐本体结论必须有真实听觉证据（Evidence Boundary，禁退回元数据加权推荐）；CPU-only 为性能基线。

## 话题词典
_关键词 → 文档 pointer，帮 Claude 快速定位相关文档。新建 discussion 文档时同步更新。_

- 标题栏 / 面包屑 / 首页音频可视化 / hero 布局 → `_ACTIVE.md`、`discussions/2026-08-02-home-now-playing-layout.md`
- 抽屉收起 / 浏览记忆 / 播放统计 / 多艺人归类 / 专辑封面 → `discussions/02-library-ux-reliability/README.md`
- 内存治理 / WebView2 内存 / 模糊降级 / memoryGovernor → `discussions/2026-08-02-memory-governor.md`
- 懂你 / 心动推荐 / 音频内容索引 / 全局 Assistant / 歌曲 comment → `discussions/2026-08-12-understanding-listener-agent-and-audio-recommendation.md`
- 实施切片 / 双层心动 / 事件账本 schema / RAG 分型检索 / provider 抽象 / MuQ 选型 → `streaming/2026-08-12-recommendation-implementation.md`
- 继续播放 / 队列上下文 / MRU → `discussions/2026-08-05-continue-playing-contexts.md`；歌词 sidecar / 拖拽降级 / e2e 修复集 → `discussions/2026-08-06-shell-hardening-batch.md`

## 快速导航
- 活跃决策 / 待决 / TODO / 最近讨论：`_ACTIVE.md`
- 完整文档索引：`_INDEX-DOCS.md`
- 历史讨论记录（14-30 天）：`_INDEX-HISTORY.md`
- 归档（超 30 天）：`_archive/`
- 项目约定：`_CONVENTIONS.md`
- 项目快照（如有）：`discussions/00-project-snapshot.md`
- 不一致清单（如有）：`discussions/01-inconsistencies.md`
