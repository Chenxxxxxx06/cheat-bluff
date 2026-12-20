# Cheat Bluff

A calm, native, local-first Windows desktop assistant for technical interview preparation, personal knowledge management, and low-latency realtime assistance.

Starting with **v1.0.0**, Cheat Bluff has been rewritten from the ground up on **Tauri v2 (Rust backend + Windows WebView2)** — removing both Electron/Chromium and the 705 MB Python/PaddlePaddle OCR runtime.

## Highlights

- **Native Win32 capture stealth**: Both the main window (toggleable) and live overlay (locked) use `WDA_EXCLUDEFROMCAPTURE`, `WS_EX_TOOLWINDOW`, and `WS_EX_NOACTIVATE` with `Ctrl+Alt+I` click-through toggling.
- **Native Rust WASAPI dual-channel capture**: Simultaneous system loopback (interviewer) + microphone capture at 16 kHz PCM16, multi-lag acoustic bleed suppression, and 160 ms local PCM early endpointing.
- **Full-duplex speculative answering & follow-up hot cache**: Instant local radar hints while listening, speculative streaming pre-warming, and `<5 ms` follow-up hot cache slots.
- **Zero-bundle offline WinRT OCR**: Uses Windows built-in `Windows.Media.Ocr.OcrEngine` (0 MB bundled) for image ingestion and silent background coding-problem screen pre-reading.
- **Encrypted local-first storage**: Windows DPAPI + AES-256-GCM encryption for API keys, knowledge bases, and interview history, with full schema and encryption compatibility with v0.8.0 user data directories via `--user-data-dir=<path>`.

## Build from source

Requires Windows 10/11 x64, Node.js 20+, Rust 1.80+ (MSVC), and Windows SDK.

```bash
npm install
npm run build
cd src-tauri && cargo test --lib
npm run tauri:build
```

## Clean public release

This repository and its published installers ship completely empty with placeholder `.invalid` default endpoints and zero personal knowledge bases, credentials, resumes, or interview records.
