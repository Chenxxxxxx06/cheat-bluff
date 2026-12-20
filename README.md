# Cheat Bluff

极简、原生、本地优先的 Windows 实时面试辅助与个人知识库工作台。

从 `v1.0.0` 起，Cheat Bluff 基于 **Tauri v2（Rust 原生后端 + Windows WebView2）** 全面重写，彻底移除了 Electron 与 Python/PaddlePaddle 运行时依赖：

| 指标 | v0.8.0 (Electron + Python OCR) | v1.0.0 (Rust + Tauri v2) |
| :--- | ---: | ---: |
| 解包占用 | ~1,187 MB | **~15–25 MB** |
| Windows 安装包 | ~300 MB | **~6–12 MB** |
| 离线 OCR 引擎 | 705 MB Python + PaddleOCR | **0 MB Windows 原生 WinRT OCR** |
| 音频采集 | 独立 sidecar 进程 | **原生 Rust WASAPI 双声道采集** |
| 窗口防共享保护 | koffi FFI 桥接 | **原生 Win32 `WDA_EXCLUDEFROMCAPTURE`** |

## 核心能力

- **全窗口防屏幕共享隐身**：主窗口与实时悬浮窗默认开启 Windows `WDA_EXCLUDEFROMCAPTURE`，悬浮窗强制锁定防捕获且不抢占焦点（`WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`），支持 `Ctrl+Alt+I` 一键切换点击穿透与交互模式。
- **原生 WASAPI 双声道分离与 160ms 端侧判停**：同步采集系统回环音频（面试官）与麦克风（本人），内置多延迟互相关外放漏音抑制与 160ms 本地 PCM 抢跑判停。
- **全双工边听边答与追问热槽**：面试官发言期间实时输出本地雷达提示并后台预热回答；每轮回答结束后异步预热追问热缓存槽，点击追问标签或命中相似追问可毫秒级出词。
- **三档自然口语与一键深挖**：支持 `Ctrl+Alt+1`（速答）/ `Ctrl+Alt+2`（标准）/ `Ctrl+Alt+3`（深挖）与 `Ctrl+Alt+D` 连续深挖防复读，拒绝公文腔与 AI 书面套话，且不与浏览器/编辑器原生快捷键冲突。
- **零依赖离线屏幕预读**：后台每 2 秒低开销帧差分监测当前编程题面，变化稳定后调用 Windows 原生 WinRT OCR 离线识别题面，零 Token 消耗。
- **本地加密知识库与无缝兼容**：使用 Windows DPAPI / OSCrypt 与 AES-256-GCM 保护所有 API Key、知识卡与面试记录；编译态 Rust BM25 + 向量混合检索可在毫秒级完成本地查询，并直接兼容 `v0.8.0` 既有加密数据目录（通过 `--user-data-dir=<目录>` 指定）。

## 快捷方式

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl + Alt + I` | 切换悬浮窗穿透 / 交互模式 |
| `Ctrl + Alt + A` | 立即基于最新面试官语音触发回答 |
| `Ctrl + Alt + S` | 静默截取当前屏幕并视觉解题 |
| `Ctrl + Alt + H` | 隐藏 / 恢复显示悬浮窗 |
| `Ctrl + Alt + 1 / 2 / 3` | 切换 速答 / 标准 / 深挖 口述长度 |
| `Ctrl + Alt + D` | 基于当前回答继续深挖 |
| `Ctrl + Alt + X` | 切换自动回答 / 手动触发模式 |
| `Ctrl + Alt + C` | 立即停止当前流式回答生成 |
| `Ctrl + Alt + Shift + Q` | 立即安全退出并保存记录 |

## 从源码构建

环境要求：Windows 10/11 x64、Node.js 20+、Rust 1.80+（MSVC 工具链）及 Windows SDK。

```bash
npm install
npm run build
cd src-tauri && cargo test --lib
npm run tauri:build
```

## 隐私与安全说明

本仓库及公开发布的安装包不包含任何个人简历、个人知识库、项目名称、面试记录或 API 密钥。默认数据存储于 `%APPDATA%\CheatBluff`，所有本地数据均绑定当前 Windows 用户 DPAPI 加密保存。

[English README](./README.en.md) · [更新日志](./CHANGELOG.md)
