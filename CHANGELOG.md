# Changelog

## v1.0.0 - 2026-12-20

Complete native rewrite on **Tauri v2 (Rust + Windows WebView2 + React 19 / TypeScript)**.

### Architecture & Footprint
- Replaced Electron + Chromium (~347 MB) and Python + PaddlePaddle (~705 MB) with a single native Rust binary + system WebView2 + Windows WinRT OCR.
- Reduced frontend bundle from 33.67 MB (835 files) to ~340 KB (3 files) with a restrained Apple / Claude / Codex light & dark design system.
- Replaced external audio sidecar with native Rust WASAPI dual-channel loopback + microphone capture, multi-lag acoustic bleed suppression, and 160 ms local PCM early endpointing.
- Replaced Python PaddleOCR with native Windows `Windows.Media.Ocr.OcrEngine` (0 MB bundled, offline `<80 ms` recognition) for both document ingestion and silent screen-diff coding problem pre-reading.
- Implemented native Windows DPAPI + Chromium OSCrypt (`Local State` + `v10` AES-256-GCM) and `LocalDataCipher` (`CHEATER-ENC-1`) for 100% lossless compatibility with existing v0.8.0 user data directories.

### Features
- Native Win32 `WDA_EXCLUDEFROMCAPTURE` stealth protection (locked on live overlay, toggleable on main window), focus-free `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE` overlay with `Ctrl+Alt+I` click-through toggle, persisted HiDPI-clamped overlay bounds across sessions, and clean main-window close lifecycle teardown.
- Full-duplex DashScope streaming ASR (`paraformer-realtime-v2` / `fun-asr-realtime` / `qwen-audio-3.0-asr-flash-streaming`, speech clarity AGC, heartbeat keep-alive, reconnect PCM buffering, and automatic fallback), `<0.1 ms` universal + dynamic technical lexicon normalization, utterance trajectory tracking with barge-in cancellation, live speculative draft promotion (skipped when local instant hit is ready), lexical + multi-vector semantic curated card direct-hit with What-if counterfactual bypass, profile-scoped hybrid retrieval, and `parentMessageId`-isolated follow-up hot cache slots wired to full-question follow-up chips.
- Three spoken answer lengths (`Ctrl+Alt+1/2/3`), one-click non-repeating deep dive (`Ctrl+Alt+D`), auto/manual toggle (`Ctrl+Alt+X`), cancel stream (`Ctrl+Alt+C`), silent screenshot vision solve (`Ctrl+Alt+S`), preparation workspaces, encrypted personal library with manual cards & curated package import, study coach JD readiness & oral flashcards, interview records with HTML/PDF/Markdown/JSON export, balance/budget tracking, and path-remapped release builds with automated binary hygiene verification.
