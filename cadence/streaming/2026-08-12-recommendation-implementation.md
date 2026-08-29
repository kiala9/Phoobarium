---
topic: “懂你”推荐实施规划（切片 / 双层心动 / RAG / 账本 schema）
started: 2026-08-12T13:47:00+08:00
status: active
last_entry: ^entry-20260829-07
---

^entry-20260812-01 [2026-08-12T13:47:00+08:00] 实施切片顺序定案：账本先行四切片
  context: 代码摸底确认无事件账本（仅 listening_daily 聚合 + 续播快照）、无离线音频分析、无 comment 基础；行为数据晚一天记录即永久丢失一天，且离线评估依赖账本积累 ~4 周。
  options: [先建 Assistant 入口, 先做音频索引管线, 事件账本先行的四切片顺序]
  chosen: Slice 0 播放事件账本 → Slice 1 离线音频索引（验收 = 随机选曲的「embedding 近邻 vs 元数据近邻」双列盲评 demo）→ Slice 2 心动融合 + 评估闭环（hindsight replay + 「换一批」interleave）→ Slice 3 comment 时间锚点 + Assistant 入口。Assistant 置末因 Evidence Boundary：音频索引存在前对音乐本体发言即违例。
  rejected:
    - 先建 Assistant 入口: 无听觉证据可引用，违反“真实听觉证据”红线。

^entry-20260812-02 [2026-08-12T13:47:30+08:00] 心动拆双层：Default 兜底 + Augmented 显式启用
  context: 现有心动（autoplaySimilar/queue_maybe_extend）即被判死刑的元数据加权（同流派+8/艺人+6/专辑+4/年份±2+2 + random()）；全库索引开销大，用户希望可选。
  options: [直接替换为 embedding 引擎, 双层结构用户显式启用增强层]
  chosen: Default Layer = 现有元数据加权（兜底/冷启动/多样性槽位）；Augmented Layer = embedding 召回 + 行为重排，用户显式启用。启用弹窗一次承载完整授权契约（CPU/磁盘占用与预计时长、索引磁盘体积、关闭时索引保留或删除）。层间降级按种子曲目粒度（种子已索引且邻居足够才走 Augmented）；索引优先级按行为热度（先听过/收藏的）；低覆盖期保留 Default 多样性槽缓解覆盖偏置；自然语言找歌的标签谱预计算共用同一索引管线与同一次授权。解释文案分流：Augmented 标「听感相似·基于实际音频分析」带模型版本溯源，Default 只标元数据关系。
  rejected:
    - 直接全量替换: 强制全库索引开销不可选，且部分索引期无兜底。

^entry-20260812-03 [2026-08-12T13:48:00+08:00] RAG 架构：不上图谱，分型检索 + embedding 只管模糊层
  context: 曲库/行为/comment 天生结构化，实体关系已在 SQLite；GraphRAG 类框架价值在从非结构化文本抽关系，此处不适用。
  options: [纯 embedding RAG, 引入图谱引擎/GraphRAG, SQLite 关系 + 分型检索工具 + embedding 模糊层]
  chosen: 不引入图引擎；已定决策中“元数据与关系图谱”的职责（辅助召回/版本消歧/来源解释/多样性）全部由现有 SQLite 关系 schema 承担（多跳即 join）。Assistant 走带工具调用的分型检索：事实统计走 SQL、听感相似走音频向量近邻（查询向量预计算、免模型）、找歌走标签谱+SQL 或文本塔、comment 语义走文本 embedding + target reference 锚点。共听转移图如需要则由账本离线物化为边表，仍是 SQLite。
  rejected:
    - 图谱引擎: 与 SQLite 重复存储、需同步维护，收益为零。
    - 纯 embedding 单通路: 事实/统计/消歧类问题证据来源不清，违反溯源要求。

^entry-20260812-04 [2026-08-12T13:48:30+08:00] Provider 抽象与部署边界：sidecar 进程 + 本地/云端可换
  context: MuQ ~300M fp32 权重加激活 1.2GB+，主进程驻留红线 90-100MB 不可破；用户要求本地开销可选。
  options: [模型进主进程, 全部强制云端, provider 抽象 + 独立 sidecar 进程]
  chosen: 索引与模型推理一律走独立 sidecar 进程（拉起-干活-退出，主进程驻留不涨）；编码器与自然语言找歌做 provider 抽象，本地与云端实现可换，盲测门槛对每个实现（含 int8 量化版本）独立生效。自然语言找歌分两档：本地档（索引期预计算固定词表标签谱→查询时 LLM 翻译成标签+SQL 近零成本；或按需加载文本塔用完即卸）、云端档（仅上传查询文本，不上传音频，轻量授权）。云端建索引不做默认（等于上传整个曲库，带宽/隐私/ToS 成本高于本地慢跑）。
  rejected:
    - 模型进主进程: 破坏内存治理成果（生产驻留 90-100MB）。

^entry-20260812-05 [2026-08-12T13:49:00+08:00] 三项技术决策：解码/许可/硬件基线
  context: bridge 仅有实时可视化 FFT 无离线解码；发行形态确认为免费开源；项目已更名 Phoobarium。
  options: [bridge C++ 离线解码先行, Rust symphonia 先行; MuQ 直用, 换宽松许可模型; CPU-only 基线, 要求 GPU]
  chosen: ①解码 symphonia（Rust）先行，能走 Rust 不写 C++；索引表记 decode_status，解不了的格式显式记账，bridge input 离线解码留二期。②免费开源形态下 MuQ 的 CC-BY-NC 可用；安装包不捆权重，启用 Augmented Layer 时从 HF 下载，绕开再分发问题。③CPU-only 为性能基线（决定时长预估文案与量化必要性），经 ONNX Runtime execution provider（Windows 上 DirectML）留 GPU/NPU 加速后门，基线不变。
  rejected:
    - bridge 解码先行: C++ 工作量阻塞切片节奏，格式覆盖问题可显式记账后置。

^entry-20260812-06 [2026-08-12T13:49:30+08:00] 事件账本 schema 全案（双 advisor 研讨合并稿）
  context: Opus 5 与 GPT 5.6 两个 advisor 独立读码研讨后合并；共识 = 独立文件/无外键/触发器强制 append-only/混合宽表/只记事实不记判定/tracks.id 为键/listening_daily 首个派生迁移。唯一架构分歧（权威事件源）由主 session 裁决、用户已确认。
  options: [前端 flush() 为权威源, bridge 事件流喂 Rust 状态机为权威源]
  chosen: 权威源 = bridge 事件流（foobar_adapter 已上报 seek/暂停/带原因 stop/new track，pipe.rs 现丢弃 data 需改为交给 Rust 侧账本状态机），前端只补意图注解（用户拖动 vs 续播恢复 seek、操作界面）；决定性理由 = 轻量最小化下 WebView 定时器节流会系统性丢数据 + end_reason unknown 归零。账本存独立 data/ 目录 SQLite（主库在 cache/ 属可重建物，删除契约：仅「清除听歌历史」可删账本）；synchronous=NORMAL；混合宽表（公共强类型列 + JSON payload）+ recommendation_items 明细表（12 个月滚动，批级行永久）+ track_alias 映射表。P0 事件 9 类：play_started/play_state_changed/play_seeked/play_progress_milestone/play_ended/favorite_changed/recommendation_mode_changed/recommendation_batch/app_lifecycle；不设 skip/complete 事件类型，记 play_ended + 原始 end_reason，标签评估层按版本派生；milestone 按真实聆听时长 10s/30s/50%/90% 触发；曝光语义 = served（不做视觉曝光探针）；「换一批」= 新 batch 行带 replaced_batch_id；队列投影需带 batch/item 来源标记；track 键用 tracks.id（无外键，play_start payload 冗余 size+duration+artist|title 廉价指纹供未来 relink）；event_version 行级演进；播放事件永久保留（重度用户 ~100-200MB/年）；listening_daily 三阶段派生迁移（双写→影子比对→切读）。
  rejected:
    - 前端 flush() 权威源: 最小化听歌场景丢数据；foobar 侧操作/多媒体键全进 unknown。
    - 视觉曝光探针（IntersectionObserver）: 滚动事件风暴 + 队列抽屉可见性本质不可测，制造虚假精度。
    - synchronous=FULL: 崩溃丢几秒行为事件可接受，不值得双倍 fsync。

^entry-20260829-07 [2026-08-29T20:30:00+08:00] Default 层短改进定案：多样性配额 / 行为重排 / 持久降权去重 / 加权抽样 / 匹配健壮化 / 会话种子简版 + CASCADE 修复
  context: Default Layer 仍是全表元数据加权 + random() 破平；同专辑必然 20 分满贯压过纯同流派 8 分；心动只看当前 1 首；listening_daily 对 tracks 的 ON DELETE CASCADE 会在托管重扫描删改名/移动曲目时静默清掉收听历史。用户已承接「先改 Default 兜底、不碰 Augmented / 账本切片 / 听觉声称」。
  options: [保持现状等 Slice 2 融合, 硬排除近期 listening_daily, 确定性 top-k + 加分, Default 层短改进六项 + 去 FK 保历史]
  chosen: ①多样性配额每批同艺人 ≤3、同专辑 ≤2（有替代时生效，配额抽空再放宽）。②行为重排：favorite +4；qualifying_plays 用 2·ln(1+plays) 防单曲循环霸榜；listening_daily.last_played_at 近 7 天线性降权，最大 −4。分数改 f64。③近期收听用降权不用硬排除；队列/会话 recent 仍先排除，排除后候选为空才放宽到全库（种子自身永不入选），小曲库不返回空。④softmax 温度 T=4 加权抽样代替确定性 top-k + SQL random()，「换一批」可注入随机源。⑤genre 按 `; , / //` 拆分做集合交集；年份 |Δ|≤2 → +2、≤5 → +1。⑥会话种子 = recent_tracks 末尾至多 3 首，当前曲权重 1.0、向前 0.5/0.25；queue_maybe_extend 与 player_play_context 共用。CASCADE：user_version 5 重建 listening_daily，去掉 tracks 外键（对齐 playback_last_session 先例）；孤儿行无害，查询都 join tracks。全部文案/注释只写元数据关系与播放计数，不写听感/已听过音乐。
  rejected:
    - 保持现状等 Slice 2: Default 仍是冷启动/降级层，满贯霸榜与历史被 CASCADE 清掉会在 Augmented 到来前一直损坏。
    - 硬排除近期 listening_daily: 与「排除放不满放宽到全库」冲突，小曲库会空。
    - 确定性 top-k 只加分: 「换一批」仍近似同一批。
