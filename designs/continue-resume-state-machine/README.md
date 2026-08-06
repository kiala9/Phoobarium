# 继续播放 · 上下文状态机

交互原型：`index.html`（可直接用浏览器打开，或 `npx serve designs` 后访问）。

## 对照截图

| 框 | 含义 |
| --- | --- |
| 绿 | 切换前正在听：`without you · 61 首` |
| 红 | 要点的目标：`Hepatica nobilis · 31 首` |
| 下图 | 动画刚结束：只剩目标 + 无关项，绿框与 J-Neration **整行消失** |

## 根因（设计层，不是动画时长）

当前实现把「后端 `playbackListResume` 快照」当成列表 **membership 真源**，在 `syncResumeRows` / `loadHistory` 里整表 `setResumeRows(backend)`。

切换瞬间后端快照经常是残缺的（checkpoint 时序、active 覆盖、竞态、后续完整 snapshot 还要再等一轮），于是：

1. 本地乐观 pin 仍有绿框  
2. 动画极短结束  
3. **残缺 snapshot 整表替换** → 绿框与其它历史行被抹掉  
4. 过几秒完整 snapshot 才回来（若回来）

动画再长也救不了「用残缺列表覆盖」这一步。

## 正确契约（mockup 里的模型 B）

| 阶段 | 谁说了算 | 允许的操作 |
| --- | --- | --- |
| idle | 后端 | 全量对齐 |
| switch_intent | **本地 membership** | pin target；标记 outgoing；禁止删行 |
| backend.accept | 后端字段 + 本地成员 | 更新 anchor/count；outgoing demote |
| history.merge | 合并 | 后端有→更新；后端无→**保留 ghost 至少一轮** |
| settle | UI | 仅收 loading，不改 membership |
| establish_new | 本地+后端 | 新项置顶；>5 才挤出最旧 |
| remove/clear | 用户显式 | 才允许删成员 |

## 怎么用原型

1. 默认是正确模型。点红框（Hepatica）→ 绿框应 debote 为 ghost/第二行，不消失。  
2. 切到「错误模型 A」再点红框 → 复现截图：绿框与 J-Neration 被抹掉。  
3. 「播放新歌单」演示第 6 个挤掉最旧。  
4. 「模拟后端缺行/完整快照」手动打 residual race。
