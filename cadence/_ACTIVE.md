# Cadence 活跃内容

_本文件承载当前活跃的决策、待决、TODO、最近讨论。硬上限 60 行 / ~1800 tokens。_
_与 `_INDEX.md`（纯索引）分工：_INDEX.md 稳定少变，本文件动态高频。_

## 当前活跃决策
_"一行摘要 + pointer"。超过 8 条时最老的移到对应 discussion 文档。上限 8 条。_

- 2026-08-06：hero 进度 marker 最终方案（经用户两轮纠偏）：不改任何布局与样式，仅把 marker 挪为 `.home-now-playing-frame` 的直接子元素并 `bottom: -4px` 定位，使亮核骑在 frame 底部分隔线（div 分隔线，等效进度轨）上；marker 横向范围修正为 meter（range input）自身跨度：`.home-now-playing-frame` 上由 JS/ResizeObserver 量出 meter 的 left/width 写入 `--progress-left/--progress-width`，新增 `.home-now-playing__marker-track` 按此几何定位，marker（含火花）移入其中并挂在 frame 层（不再随 motion.section 卸载）；封面遮住的那段不再计入行程。全分辨率实测 dy=-1.0（骑线）、dx≈0（对 input 填充端点）。同批加滑动摩擦火花：marker 位移超阈值时向运动反方向抛白色火花（正向左后抛、反向右前抛）；用户校准后强度——蠕行档间隔改为**节拍跟随**：新增 `src/services/beatPulse.ts` 统一频谱轮询（RealtimeSpectrum 改为订阅制，不再自轮询），低频（前 8 段）能量谱通量 onset 检测（EMA 自适应阈值 2.2×、240ms 最小间隔、首帧基线），播放中每个 onset 触发一次蠕行爆发，火花节奏跟随任意歌曲真实 BPM，无需 BPM 元数据；跳转大爆发仍走 progress delta。低 BPM 保底：播放中除 onset 触发外，另设 ~700ms 底线节奏——距上次爆发 ≥700ms 即补一次小火花，与 onset 共用 lastSpark 节流（onset 命中会重置计时，不叠加）；实现于 `HomePage.tsx` 的 beat 订阅 effect（setInterval 240ms 轮询检查）。中途的 rail 锚定 + 流光两版均被用户否决回滚，教训：此组件先出视觉帧确认再动。
- 2026-08-06：继续播放「中间态串数据」（A 行显示 B 上下文曲目/首数/封面，暂停+刷新才恢复）根因在后端读路径：`playback_last_session.context_id` 由持久化 active-context 标记盲盖，不经 `player_play_context` 的播放（Bridge 接管等）使标记过期，`list_playback_resume` 的 last-session 合并就把 live 数据并进错误的行。修复三层：①进度写携带 source 时按双胞胎归并/铸 id 规则让标记自愈（`db.rs record_playback_progress`）；②last-session 合并加作用域——双方队列到 live 曲目为止前缀一致才合并（`resume_session_belongs_to_context`）；③前端 explicit source 不含 currentTrack 时延迟 establish（`shouldDeferEstablish`），12s 后端未接受则删除被拒绝的 provisional。已知代价：live 曲目进入心动新尾时 active 行暂显建立时锚点，freeze 后自愈。已知残留：`playContextWithSourceRecovery` 用原 contextId + fallback source 交叉写（罕见，备查）。
- 2026-08-12：“懂你”实施四切片：Slice 0 播放事件账本 → 1 离线音频索引（验收=听感相似 vs 元数据近邻盲评 demo）→ 2 心动融合+评估闭环（hindsight replay + 「换一批」interleave）→ 3 comment 时间锚点+Assistant 入口。心动拆双层：Default=现有元数据加权（兜底/冷启动/多样性槽），Augmented=embedding 召回+行为重排（显式启用+授权弹窗承载开销/磁盘/删除契约，按种子曲目粒度降级，行为热度优先索引）。详见 `streaming/2026-08-12-recommendation-implementation.md`。
- 2026-08-12：RAG 不引入图谱引擎：SQLite 关系 schema 承担消歧/解释/多样性职责，embedding 只管听感与语义模糊层，Assistant 走带工具调用的分型检索；编码器/自然语言找歌做 provider 抽象（本地 sidecar / 云端可选，盲测门槛按实现含量化版独立生效），索引与推理一律独立 sidecar 进程不进主进程；解码 symphonia 先行（`decode_status` 记账，bridge 离线解码二期）；MuQ CC-BY-NC 在免费开源形态下可用（权重不捆包，启用时下载）；CPU-only 基线 + ONNX execution provider（DirectML）留 GPU/NPU。
- 2026-08-12：事件账本 schema 定案（双 advisor 研讨合并）：独立 `data/` 目录 SQLite（无外键、触发器强制 append-only、synchronous=NORMAL）；权威源=bridge 事件流喂 Rust 状态机（`pipe.rs` 停止丢弃事件 data），前端只补意图注解；混合宽表+`recommendation_items` 明细（12 个月滚动）+`track_alias`；9 类 P0 事件，只记事实不记判定（`play_ended`+原始 end_reason，skip/complete 评估层派生）；milestone 按真实聆听 10s/30s/50%/90%；曝光语义 served；`listening_daily` 三阶段派生迁移。全案见 `streaming/2026-08-12-recommendation-implementation.md` ^entry-20260812-06。

## 待决清单
_尚未解决、需要后续处理的开放问题。上限 10 条。_

- 离线评估成功阈值：账本积累满 4 周后，以 Default Layer 的 hindsight replay 跑出基线再定数（先定条件，不拍脑袋定数字）。
- Assistant 本体的模型选型与对话隐私契约：Slice 3 前决，音频索引立起来之前不展开。
- Comment 时间锚点交互形态：Codex visualizations 原型迁移，待 Slice 1/2 数据结构稳定后对齐。

## TODO
_需要执行的明确任务（非决策）。上限 10 条。_

## 最近讨论（近 14 天）
_最近 14 天的讨论记录摘要。超过 14 天自动移到 _INDEX-HISTORY.md。上限 5 行。_

| 日期 | 主题 | 结论摘要 | 相关文档 |
| --- | --- | --- | --- |
| 2026-08-02 | 内存治理 | 方案 A 完整回路 + 真休眠 + 视口窗口 purge；生产构建峰值 445-517MB、驻留 90-100MB；以生产构建为度量基准 | `discussions/2026-08-02-memory-governor.md` |
| 2026-08-12 | “懂你”实施规划 | 四切片顺序、双层心动、RAG 分型检索、provider 抽象、解码/许可/硬件三决策、账本 schema 全案定案 | `streaming/2026-08-12-recommendation-implementation.md` |
| 2026-08-29 | 心动 Default 层短改进 | 多样性配额/行为重排/持久降权/加权抽样/匹配健壮化/会话种子 + CASCADE 去外键保历史 | `streaming/2026-08-12-recommendation-implementation.md` |

<!-- 硬上限 60 行 / ~1800 tokens。超出时触发补救流程（详见 _CONVENTIONS.md 的记录协议节）。 -->
