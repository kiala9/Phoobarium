# Foobaka Next — 首页实时频谱原型

日期：2026-08-01

> 最终选型见 [`../2026-08-02-realtime-spectrum-selected/`](../2026-08-02-realtime-spectrum-selected/)；本目录保留第一轮探索与基线。

## 已锁定语义

- 首页“正在播放”区域展示来自实际播放流的实时频谱。
- 它不是整曲波形、播放进度的彩色前缀，也不是与音频无关的随机装饰动效。
- 底部播放器继续承担 seek；首页频谱保留 `当前时间 / 总时长` 读数，但不新增第二套进度控件。

## 输入与权威边界

- [`00-baseline-home.png`](./00-baseline-home.png)：当前生产界面的视觉基线，2560 × 1512。
- [`../2026-07-31-imagegen-v1/01-library-home.png`](../2026-07-31-imagegen-v1/01-library-home.png)：仅用于参考原设计稿中频谱的大致位置和密度。

ImageGen 会重绘整张位图，三个输出均缩放到约 1619 × 972，并在少量小字号文字上产生漂移。后续实现时，只把生成图里的**频谱区域**当设计指令；标题、文案、封面、背景、导航、间距和播放器仍以 `00-baseline-home.png` 与当前 React 代码为准。

## 方案

### A — Compact Bars（历史候选）

![Compact bars](./01-compact-bars.png)

- 单排细柱、无容器、弱辉光，最接近原设计稿的克制密度。
- 频谱与时间读数能共享一行，不侵入背景角色。
- 适合 20–24 个对数频段，加 attack/release 平滑。

### B — Bipolar Spectrum

![Bipolar spectrum](./02-bipolar-spectrum.png)

- 以中心线向上下展开，动势最强。
- 用户最终选定这一几何方向，并将蓝紫色改为白色；定稿见 [`../2026-08-02-realtime-spectrum-selected/`](../2026-08-02-realtime-spectrum-selected/)。

### C — Peak-hold Analyzer

![Peak-hold analyzer](./03-peak-hold-analyzer.png)

- 每个频段包含当前电平与短暂峰值帽，更像专业桌面音频工具。
- 信息感强于 A；若采用，需要在实现中明确 peak-hold 的保持和衰减行为。

## 选型结果

采用 B 的双向频谱几何，颜色收敛为中性白色。A、C 以及后续彩色 v2 方案均不再作为生产方向。

完整提示词见 [`prompts.md`](./prompts.md)。
