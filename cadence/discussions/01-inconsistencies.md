# 文档-代码不一致清单

> cadence 扫描时识别。使用 `[ ]` 复选框标记处理状态。
> 本次 scanner worker 超时，清单是主流程基于 README、docs、manifest 和关键实现的降级结果。

## 🔴 关键（待处理 1 / 已处理 0）

- [ ] **Bridge session 示例的过期时间与实现不一致**
  - 说法 A（`docs/protocol.md` L20-L22）：示例 `createdAt=00:00`、`expiresAt=01:00`，表现为 1 小时有效期。
  - 说法 B（`src-tauri/src/session.rs` L104-L105）：实现使用 `chrono::Duration::hours(12)`，有效期为 12 小时。
  - 建议：代码是当前事实；将协议示例改成 12 小时或明确标注示例的时长仅为占位，避免安全/会话回答错误。

## ⚪ 其他（待处理 3 / 已处理 0，默认折叠）

<details>
<summary>展开查看</summary>

- [ ] **`check:rust` 脚本未覆盖文档所说的 all-targets 检查**
  - 说法 A（`docs/testing.md` L26-L32）：快速检查使用 `cargo check --manifest-path src-tauri/Cargo.toml --all-targets`。
  - 说法 B（`package.json` L18）：`check:rust` 只运行 `cargo check --manifest-path src-tauri/Cargo.toml`，没有 `--all-targets`。
  - 建议：若 `pnpm check:rust` 是文档入口，补上 `--all-targets`；否则在文档中说明两者覆盖范围不同。

- [ ] **浏览器预览与 standalone 测试的 Bridge 版本号没有和 canonical SDK 版本对齐说明**
  - 说法 A（`docs/protocol.md` L67）：协议示例为 Bridge `0.4.2`；SDK component 也声明 `0.4.2`（`bridge/component/component_entry.cpp` L20-L21）。
  - 说法 B（`src/services/backend.ts` L458-L460）：浏览器 preview fixture 显示 `0.3.0`；standalone fixture 使用 `0.4.0`（`bridge/tests/test_main.cpp` L141）。
  - 建议：保留 fixture 版本也可以，但应在 preview/test 文档中明确它们是模拟值，避免被误读为生产 Bridge 版本。

- [ ] **根目录存在重复的 cadence 元文件**
  - 说法 A（cadence 现行约定）：canonical 路径应为 `cadence/_INDEX.md` 与 `cadence/_ACTIVE.md`（本目录的 `_CONVENTIONS.md` 目录约定）。
  - 说法 B（项目根）：另有 `_INDEX.md` 与 `_ACTIVE.md`，内容也是 cadence scaffold，但不在 `cadence/` 下。
  - 建议：确认根目录文件是旧遗留还是有意的入口；在未确认前不要删除或覆盖，以免丢失用户内容。

</details>

## ✓ 已处理 / 已忽略

暂无。以下项目被核对为一致，未列入清单：README 的 Node 22/pnpm 约束与 package/CI、README 的目录定位与实际顶层目录、CI 的 frontend/Rust/standalone bridge job、Playwright 的 1440/1920/3840 视口、以及协议 v2 的主要方法和能力名。

