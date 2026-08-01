# Foobaka Next — 首页实时频谱 v2

日期：2026-08-02

> 状态：整组已否决。用户认为三稿过于花哨；最终定稿回到第一轮双向频谱，只将频谱改成白色。见 [`../2026-08-02-realtime-spectrum-selected/`](../2026-08-02-realtime-spectrum-selected/)。

## 本轮反馈

- 不再把蓝紫渐变当作频谱的默认视觉 token。
- 频谱横向铺得更开，但不能压到背景角色的脸与花束。
- 左侧封面/曲目信息块与第一根频谱柱之间保留更明显的呼吸区。
- 首页原有播放进度条继续保留在频谱下方；频谱本身不表达播放进度。

## 权威边界

- 编辑基线：[`../2026-08-01-realtime-spectrum/00-baseline-home.png`](../2026-08-01-realtime-spectrum/00-baseline-home.png)，2560 × 1512。
- 第一轮参考：[`../2026-08-01-realtime-spectrum/01-compact-bars.png`](../2026-08-01-realtime-spectrum/01-compact-bars.png)，只用于频谱几何参考。

ImageGen 输出约为 1630 × 965，并会重绘少量小字号文字。后续实现只认本文件定义的频谱、间距、色彩与进度条关系；其他 UI 继续以当前 React 代码和干净基线为准。

## 方案

### V2-A — Cover-reactive Aurora

![Cover-reactive aurora](./01-cover-reactive-aurora.png)

- 从当前封面抽取瓷白、冰青、海玻璃绿，并用少量橙红作能量峰值。
- 清透、与封面关联强，但整体仍偏冷，和旧蓝紫方案的距离不算最大。

### V2-B — Frequency Heat-map

![Frequency heat-map](./02-frequency-heatmap.png)

- 低频珊瑚橙/琥珀，中频酸性黄绿，高频水青；频率区间本身拥有色彩语义。
- 最大胆、识别最快，但饱和色密度高，容易接近独立 EQ 插件的视觉语言。

### V2-C — Copper × Mint Peak-hold（已否决）

![Copper and mint peak-hold](./03-copper-mint-peak-hold.png)

- 暖铜、淡金和象牙白表示当前电平；薄荷/青绿色短帽表示 peak hold。
- 明显跳出蓝紫，同时保持首页的安静感；与封面、角色背景和绿色“正在播放”状态点都能建立关系。
- 左侧留白、横向展开和角色避让最接近生产可用状态。

## V2-C 历史 token（不用于实施）

建议作为 Canvas/SVG 首版参数，而不是逐像素复制生成图：

- 频段：24 个对数频段。
- 宽度：约 500–580 px；高度：约 92–118 px。
- 左侧间距：曲目信息/控制块结束后保留 80–96 px，再出现第一根柱。
- 当前电平：`#C8874F` → `#E7B66D` → `#F2DFC0` 的克制纵向亮度变化。
- peak-hold：`#62E4BE`；只占 2–3 px 高度，不加大面积辉光。
- 静默柱：`rgb(117 128 139 / 20%)`。
- 圆角：1.5–2 px；无外框、无玻璃卡片、无坐标轴。
- 进度条位于频谱下方，真实 input 轨道与可见线必须是同一宽度；`progress = 1` 时填充到右端点。

完整提示词见 [`prompts.md`](./prompts.md)。
