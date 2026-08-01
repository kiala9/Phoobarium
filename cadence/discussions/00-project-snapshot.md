# 项目现状快照（2026-08-01 扫描生成）

> ⚠️ 这是 cadence 自动生成的初版档案，可能有错漏。
> 请阅读后手动修正。标 [TBD] 的部分需要你补充。
>
> 本次 project-scanner 在规定的 1 分钟内未完成，因此由主流程按同一
> `scan-rules.md` 范围完成了降级扫描。只写入 `cadence/`，未修改源代码或
> 项目原有文档。

## 规模概览

- 项目类型：Polyglot（TypeScript/React/Vite + Tauri/Rust + C++/CMake）[来源：`package.json`、`src-tauri/Cargo.toml`、`bridge/CMakeLists.txt`]
- 主要语言：TypeScript/TSX、Rust、C++20 [来源：上述 manifest 与 `bridge/CMakeLists.txt`]
- 文件数：约 201 个当前可见文件（不含 `.gitignore` 排除项；包含本次 cadence 初始骨架）[来源：2026-08-01 项目 glob 扫描]
- Git 历史：可见 1 条提交 `a0d4cb0 feat: bootstrap Foobaka Next desktop player` [来源：`git log --oneline -50`]
- 工作树状态：存在大量已修改及未跟踪文件；本快照不把这些改动归因给本次 cadence 初始化 [来源：`git status --short`]

## 一句话定位

Foobaka Next 是一个面向 Windows x64 的 Tauri 2 + React 媒体播放器；Foobaka 持有媒体库、播放列表、队列、搜索、封面和歌词，隐藏的便携 foobar2000 进程只负责播放、DSP、输出和元数据/封面提取。[来源：`README.md` L3-L7]

## 技术栈

- 前端：React `^19.1.0`、React DOM `^19.1.0`、TypeScript `~5.8.3`、Vite `^7.0.4`、Motion、Zustand、TanStack React Virtual、Lucide React [来源：`package.json` L27-L35、L37-L49]
- 桌面壳：Tauri 2 / WebView2；Windows x64 运行目标 [来源：`README.md` L22-L26、`src-tauri/Cargo.toml` L17-L24]
- Rust 核心：Tauri、Tokio、`rusqlite` bundled SQLite、FTS5、`notify`、`reqwest` rustls、`image`（JPEG/PNG/WebP）、`walkdir`、`encoding_rs` [来源：`src-tauri/Cargo.toml` L20-L44]
- Native Bridge：C++20、CMake 3.24+、x64 named-pipe protocol v2；可选官方 foobar2000 SDK component 目标 [来源：`bridge/CMakeLists.txt` L1-L24、L70-L160、`docs/protocol.md` L1-L7]
- 托管播放后端：foobar2000 x64 `2.25.10`；安装到 `%LOCALAPPDATA%\\Foobaka\\backend\\foobar2000`，由应用下载并校验 [来源：`README.md` L9-L18、`src-tauri/src/backend.rs` L21-L26、`src-tauri/src/session.rs` L31-L41]
- 测试：Vitest 单测、Playwright Chromium smoke/visual、Rust tests、CMake/CTest standalone Bridge tests [来源：`package.json` L11-L24、`.github/workflows/ci.yml` L16-L139]

## 主要目录结构

```text
bridge/       C++20 protocol core、named-pipe transport、SDK adapter 与 standalone tests
cadence/      本次初始化生成的工作流档案
docs/         architecture、protocol、testing、legacy baseline、assets 与设计审计
public/       Vite 静态资源和应用图标
scripts/      Bridge SDK、图标、检查和 live bridge 脚本
src/          React 页面、组件、stores、hooks、frontend backend service
src-tauri/    Tauri/Rust backend、SQLite、IPC、migration、scanner、icons/resources
tests/        unit、Playwright e2e、visual snapshots
```

[来源：2026-08-01 项目 glob 扫描；二级文件示例来自 `src/`、`src-tauri/`、`bridge/`、`tests/`]

## 关键模块推断

- `src/pages/` + `src/components/`：承载 home、library、albums、artists、songs、playlists、search、queue、lyrics 与 audio-engine UI；这是基于目录/文件名的推断，业务边界以代码为准。[来源：目录扫描、`README.md` L54-L62]
- `src-tauri/src/backend.rs`、`session.rs`、`pipe.rs`、`rpc.rs`：托管 foobar 生命周期、当前用户会话文件、认证 named pipe 和 RPC；模块职责由文件内容可确认。[来源：文件扫描、`docs/architecture.md` L34-L69]
- `src-tauri/src/db.rs`、`scanner.rs`、`migration.rs`、`artwork.rs`、`lyrics.rs`：SQLite/FTS5、媒体扫描、一次性 legacy migration、封面缓存和歌词解析。[来源：文件扫描、`docs/architecture.md` L71-L107]
- `bridge/src/` + `bridge/component/`：通用协议/传输核心与 foobar SDK 适配层；SDK component 只通过 `FOOBAR_SDK_DIR` 条件构建。[来源：`bridge/CMakeLists.txt` L26-L31、L70-L160]

## 识别到的配置 / 外部依赖

- Node/pnpm：README 要求 Node.js 22、pnpm 11；manifest 固定 `pnpm@11.3.0`。[来源：`README.md` L22-L26、`package.json` L51]
- Rust/Windows：Rust stable、`x86_64-pc-windows-msvc`、Visual Studio C++ workload、Windows SDK、CMake、WebView2。[来源：`README.md` L22-L26]
- GitHub Actions：Windows CI 分 frontend、Rust、standalone bridge 三个 job，固定 pnpm 11.3.0 / Node 22，并运行 typecheck、unit、Vite、Playwright、Cargo 与 CTest。[来源：`.github/workflows/ci.yml` L16-L139]
- 托管安装器：官方 `foobar2000-x64_v2.25.10.exe`，SHA-256 和版本常量写在 Rust backend。[来源：`src-tauri/src/backend.rs` L21-L26]
- 会话/IPC：`%LOCALAPPDATA%\\Foobaka\\run\\session.json` 与随机 `foobaka-next-*` named pipe；代码对 session 目录应用 owner-only ACL。[来源：`src-tauri/src/session.rs` L31-L64、L92-L123]
- `.env.example`、顶层 `config/`、Docker/K8s 配置：未在本次可见文件扫描中发现。[来源：2026-08-01 项目 glob 扫描]

## 已有文档摘要

- `docs/architecture.md`：产品、React、Tauri/Rust、Bridge 与隐藏 foobar 的 ownership/runtime topology，以及扫描、歌词、封面和 legacy migration 语义。[来源：`docs/architecture.md` L1-L117]
- `docs/protocol.md`：Bridge protocol v2 的 discovery、identity、framing、HELLO/WELCOME、请求/事件、queue、media、artwork、audio 与 threading contract。[来源：`docs/protocol.md` L1-L213]
- `docs/testing.md`：干净 Windows runner 的自动化 baseline、live SDK smoke、Playwright/visual matrix、legacy migration、故障恢复和性能验收目标。[来源：`docs/testing.md` L1-L261]
- `docs/legacy-baseline.md`：2026-07-30 的 `E:\\foobaka` 只读兼容性 fixture、foobar 版本/架构、x86 组件不匹配和 BG.png provenance。[来源：`docs/legacy-baseline.md` L1-L44]
- `docs/assets.md`：`public/assets/BG.png` 尚未确认再发布版权，公开发行前必须替换或确认授权；app icon 为项目本地 SVG。[来源：`docs/assets.md` L1-L25]
- `docs/design-audits/`、`docs/design-redesign/`：存在 2026-07-31 的视觉审计/重设计产物；本次仅登记路径，未逐张评审。[来源：项目 glob 扫描]

## 设计意图（来源：`docs/architecture.md`，2026-07）

Foobaka 是持久化产品真值；foobar2000 是隔离的实现细节。React 不接触任意路径、named pipe 或 SQLite；Rust 拥有生命周期、库、队列、migration 与缓存；Bridge 只做 SDK 适配和协议传输。[来源：`docs/architecture.md` L3-L5、L24-L56]

## 最近 3 个月活跃的模块

当前可见 git 历史只有一条 bootstrap 提交，无法从提交热度可靠推断最近三个月的活跃模块。[来源：`git log --oneline -50`]

## 未知 / 待补充

- 项目目标和目标用户：[TBD]
- 核心业务逻辑：[TBD]
- 已知技术债：[TBD]
- 历史关键决策：[TBD]

## 扫描警告

- project-scanner worker 在 1 分钟内未完成，以上内容是主流程按相同规则完成的降级扫描；应在后续需要时重新扫描以补齐 git 热度和更深的文档-代码比对。
- 未发现可用 Express/FastAPI/Spring 等 HTTP 路由定义；项目是桌面 IPC 应用，因此 API 路由项未做深度 AST 解析。[来源：代码模式扫描]
- 仓库根部另有未纳入 canonical `cadence/` 的 `_INDEX.md` / `_ACTIVE.md` 文件；本次未修改它们。若不是有意保留的旧档案，后续应明确唯一真值路径。

