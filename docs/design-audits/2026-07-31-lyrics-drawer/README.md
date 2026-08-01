# Foobaka 歌词抽屉 UX 审计

- Figma: <https://www.figma.com/design/91k8KWtumH4i9S2h3WOJ0Y>
- 审计日期：2026-07-31
- 原始截图：`source.png`
- Figma 验证渲染：`figma-audit-render.png`

## 标注结论

1. 状态冲突：标题显示“未在播放”，但抽屉仍保留预览歌词。
2. 背景层级错误：`BG.png` 被重新画进抽屉，而不是作为全局底层被揭露。
3. 假 reveal 拼接缝：额外 reveal 栏与第二层玻璃形成硬竖缝并裁断人物。
4. 歌词对比不足：非当前行只有 30% 白色，视觉上接近禁用态。
5. 有效宽度被吃掉：抽屉宽度再次被 reveal 与左右 padding 压缩，中文频繁折行。

## 建议方向

全局 BG 底层 → 封面液体层左退 → 单一透明歌词玻璃。无播放时显示空状态；删除抽屉内 BG 与 reveal 栏；邻近歌词提升至约 52%。
