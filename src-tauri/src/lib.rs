pub mod ai_client;
pub mod asr;
pub mod asr_lexicon;
pub mod audio;
pub mod crypto;
pub mod export;
pub mod extractors;
pub mod followup_cache;
pub mod knowledge;
pub mod prompts;
pub mod realtime;
pub mod screen_prereader;
pub mod settings;
pub mod store;
pub mod study_coach;
pub mod trajectory;
pub mod win32_stealth;
pub mod win_ocr;

use crate::ai_client::{AiClient, ChatMessage, CompletionRequest};
use crate::audio::{
    analyze_stereo_pcm_level, list_devices, now_epoch_ms, start_dual_capture, AudioDeviceInfo,
    DualAudioCaptureHandle,
};
use crate::crypto::{LocalDataCipher, OsCryptStore};
use crate::export::{build_interview_export_html, build_interview_export_markdown};
use crate::extractors::{extract_document_bytes, scan_folder_safe};
use crate::knowledge::{
    import_curated_package, resolve_allowed_document_ids, sha256_hex, KnowledgeIndex, SearchHit,
};
use crate::prompts::build_preparation_system_prompt;
use crate::realtime::{RealtimeManager, SessionSnapshot, TriggerAnswerInput};
use crate::settings::{
    resolve_user_data_dir, AiSettingsStore, BudgetAssumptions, BudgetEstimate, DesktopPrefs,
    DesktopPrefsStore, InterviewBudgetStore, OverlayBounds, PublicAiSettings, SaveAiSettingsInput,
};
use crate::store::{
    iso_now, InterviewRecord, PersonalCard, PersonalFeedback, PersonalProfile, PersonalSource,
    ReplicaDataStore, SpokenAnswers, WorkspaceRecord,
};
use crate::study_coach::{
    analyze_jd_readiness, build_review_digest, build_study_cues, InterviewReviewDigest,
    JdReadinessReport, StudyCues,
};
use crate::win32_stealth::{
    apply_capture_stealth, apply_overlay_ex_styles, get_primary_work_area, show_overlay_inactive,
    StealthStatus, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use tauri::{
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub struct AppState {
    pub user_data_dir: PathBuf,
    pub store: Arc<RwLock<ReplicaDataStore>>,
    pub knowledge: Arc<RwLock<KnowledgeIndex>>,
    pub ai_settings: Arc<RwLock<AiSettingsStore>>,
    pub desktop_prefs: Arc<RwLock<DesktopPrefsStore>>,
    pub budget: Arc<RwLock<InterviewBudgetStore>>,
    pub ai_client: AiClient,
    pub realtime: Arc<RealtimeManager>,
    pub overlay_passive: Arc<Mutex<bool>>,
    pub own_hwnds: Arc<Mutex<Vec<isize>>>,
    pub meter_handle: Arc<Mutex<Option<DualAudioCaptureHandle>>>,
    pub overlay_bounds_save_seq: Arc<AtomicU64>,
    pub is_shutting_down: Arc<AtomicBool>,
}

fn window_hwnd(win: &WebviewWindow) -> isize {
    #[cfg(windows)]
    {
        win.hwnd().map(|h| h.0 as isize).unwrap_or(0)
    }
    #[cfg(not(windows))]
    {
        let _ = win;
        0
    }
}

fn register_own_hwnd(state: &AppState, hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    let mut hwnds = state.own_hwnds.lock();
    if !hwnds.contains(&hwnd) {
        hwnds.push(hwnd);
    }
}

fn apply_window_stealth_safe(win: &WebviewWindow, enabled: bool) -> (bool, u32, String) {
    let _ = win.set_content_protected(enabled);
    let hwnd = window_hwnd(win);
    let win_clone = win.clone();
    let _ = win.run_on_main_thread(move || {
        let _ = win_clone.set_content_protected(enabled);
        let _ = apply_capture_stealth(hwnd, enabled);
    });
    apply_capture_stealth(hwnd, enabled)
}

fn enforce_window_stealth(app: &AppHandle, state: &AppState) -> StealthStatus {
    let main_enabled = state.desktop_prefs.read().prefs.stealth.main_window_hidden_from_capture;
    let mut last_affinity = if main_enabled {
        WDA_EXCLUDEFROMCAPTURE
    } else {
        WDA_NONE
    };
    let mut last_mode = if main_enabled {
        "exclude_from_capture".to_string()
    } else {
        "visible".to_string()
    };

    if let Some(main_win) = app.get_webview_window("main") {
        let hwnd = window_hwnd(&main_win);
        register_own_hwnd(state, hwnd);
        let (_ok, aff, mode) = apply_window_stealth_safe(&main_win, main_enabled);
        last_affinity = aff;
        last_mode = mode;
    }
    if let Some(overlay_win) = app.get_webview_window("overlay") {
        let hwnd = window_hwnd(&overlay_win);
        register_own_hwnd(state, hwnd);
        // Overlay is ALWAYS locked WDA_EXCLUDEFROMCAPTURE!
        let _ = apply_window_stealth_safe(&overlay_win, true);
        let passive = *state.overlay_passive.lock();
        let _ = overlay_win.run_on_main_thread(move || {
            apply_overlay_ex_styles(hwnd, passive, !passive);
        });
    }

    let status = StealthStatus {
        enabled: main_enabled,
        overlay_locked: true,
        affinity: last_affinity,
        mode: last_mode,
        platform_supported: cfg!(windows),
    };
    let _ = app.emit("stealth:changed", &status);
    status
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppOverview {
    version: String,
    user_data_dir: String,
    ocr_languages: Vec<String>,
    stealth: StealthStatus,
    prefs: DesktopPrefs,
    ai_settings: PublicAiSettings,
    session: SessionSnapshot,
    profile_count: usize,
    card_count: usize,
    indexed_chunks: usize,
    workspace_count: usize,
    interview_count: usize,
}

#[tauri::command]
fn get_app_overview(app: AppHandle, state: State<'_, AppState>) -> AppOverview {
    let stealth = enforce_window_stealth(&app, &state);
    let st = state.store.read();
    let active_interviews = st
        .state
        .interviews
        .iter()
        .filter(|i| i.deleted_at.is_none())
        .count();
    AppOverview {
        version: env!("CARGO_PKG_VERSION").to_string(),
        user_data_dir: state.user_data_dir.display().to_string(),
        ocr_languages: win_ocr::list_ocr_languages(),
        stealth,
        prefs: state.desktop_prefs.read().prefs.clone(),
        ai_settings: state.ai_settings.read().public_settings(),
        session: state.realtime.snapshot(),
        profile_count: st.state.personal_library.profiles.len(),
        card_count: st.state.personal_library.cards.len(),
        indexed_chunks: state.knowledge.read().chunk_count(),
        workspace_count: st.state.workspaces.len(),
        interview_count: active_interviews,
    }
}

// ── Stealth & Desktop Preferences ──

#[tauri::command]
fn get_stealth_status(app: AppHandle, state: State<'_, AppState>) -> StealthStatus {
    enforce_window_stealth(&app, &state)
}

#[tauri::command]
fn set_main_stealth(app: AppHandle, state: State<'_, AppState>, enabled: bool) -> Result<StealthStatus, String> {
    {
        let mut prefs = state.desktop_prefs.write();
        prefs.prefs.stealth.main_window_hidden_from_capture = enabled;
        prefs.save().map_err(|e| e.to_string())?;
    }
    Ok(enforce_window_stealth(&app, &state))
}

#[tauri::command]
fn get_desktop_prefs(state: State<'_, AppState>) -> DesktopPrefs {
    state.desktop_prefs.read().prefs.clone()
}

#[tauri::command]
fn save_desktop_prefs(
    app: AppHandle,
    state: State<'_, AppState>,
    theme: Option<String>,
    accent: Option<String>,
    default_answer_length: Option<String>,
    overlay_opacity: Option<f32>,
    overlay_font_size: Option<u32>,
) -> Result<DesktopPrefs, String> {
    let updated = {
        let mut store = state.desktop_prefs.write();
        if let Some(t) = theme {
            store.prefs.theme = t;
        }
        if let Some(a) = accent {
            store.prefs.accent = if a.is_empty() { None } else { Some(a) };
        }
        if let Some(l) = default_answer_length {
            store.prefs.default_answer_length = l;
        }
        if let Some(op) = overlay_opacity {
            store.prefs.overlay_opacity = op.clamp(0.45, 1.0);
        }
        if let Some(fs) = overlay_font_size {
            store.prefs.overlay_font_size = fs.clamp(12, 22);
        }
        store.save().map_err(|e| e.to_string())?;
        store.prefs.clone()
    };
    let _ = app.emit("prefs:changed", &updated);
    Ok(updated)
}

// ── AI Settings & 4-Way Connection Test ──

#[tauri::command]
fn get_ai_settings(state: State<'_, AppState>) -> PublicAiSettings {
    state.ai_settings.read().public_settings()
}

#[tauri::command]
fn save_ai_settings(
    state: State<'_, AppState>,
    input: SaveAiSettingsInput,
) -> Result<PublicAiSettings, String> {
    state
        .ai_settings
        .write()
        .save(input)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn clear_ai_api_key(state: State<'_, AppState>) -> Result<PublicAiSettings, String> {
    state
        .ai_settings
        .write()
        .clear_api_key()
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn test_ai_connections(state: State<'_, AppState>) -> Result<Value, String> {
    let creds = state
        .ai_settings
        .read()
        .resolve_credentials()
        .map_err(|e| e.to_string())?;
    let ai = state.ai_client.clone();
    let emb_probe = vec!["面试模型连接测试".to_string()];

    let (chat_res, vision_res, emb_res, asr_res) = tokio::join!(
        ai.test_chat(&creds),
        ai.test_vision(&creds),
        ai.embed(&creds, &emb_probe, 10_000),
        asr::test_asr_connection(&creds),
    );

    let components = json!({
        "回答模型": match &chat_res {
            Ok(r) => json!({ "ok": true, "detail": r.trim() }),
            Err(e) => json!({ "ok": false, "detail": e.to_string() }),
        },
        "图片模型": match &vision_res {
            Ok(r) => json!({ "ok": true, "detail": r.trim() }),
            Err(e) => json!({ "ok": false, "detail": e.to_string() }),
        },
        "Embedding": match &emb_res {
            Ok(vs) => json!({ "ok": true, "detail": format!("{} 维", vs.first().map(|v| v.len()).unwrap_or(0)) }),
            Err(e) => json!({ "ok": false, "detail": e.to_string() }),
        },
        "实时语音": match &asr_res {
            Ok(msg) => json!({ "ok": true, "detail": msg }),
            Err(e) => json!({ "ok": false, "detail": e.to_string() }),
        },
    });
    let ok = chat_res.is_ok() && vision_res.is_ok() && emb_res.is_ok() && asr_res.is_ok();
    Ok(json!({ "ok": ok, "components": components }))
}

// ── Audio Devices & Settings Live Meter ──

#[tauri::command]
fn get_audio_devices(state: State<'_, AppState>) -> Value {
    let devices: Vec<AudioDeviceInfo> = list_devices();
    let sel = state.desktop_prefs.read().prefs.audio_devices.clone();
    json!({
        "devices": devices,
        "selection": sel,
    })
}

#[tauri::command]
fn set_audio_selection(
    state: State<'_, AppState>,
    microphone_device_id: String,
    system_audio_device_id: String,
) -> Result<Value, String> {
    let mut store = state.desktop_prefs.write();
    store.prefs.audio_devices.input_device_id = microphone_device_id;
    store.prefs.audio_devices.output_device_id = system_audio_device_id;
    store.save().map_err(|e| e.to_string())?;
    Ok(json!(store.prefs.audio_devices))
}

#[tauri::command]
fn start_audio_meter(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    stop_audio_meter(state.clone());
    let sel = state.desktop_prefs.read().prefs.audio_devices.clone();
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(32);
    let handle = start_dual_capture(sel.input_device_id, sel.output_device_id, true, tx);
    *state.meter_handle.lock() = Some(handle);

    tokio::spawn(async move {
        while let Some(pcm) = rx.recv().await {
            if let Some(level) = analyze_stereo_pcm_level(&pcm, now_epoch_ms()) {
                let _ = app.emit("audio:meter", &level);
            }
        }
    });
    Ok(())
}

#[tauri::command]
fn stop_audio_meter(state: State<'_, AppState>) {
    if let Some(h) = state.meter_handle.lock().take() {
        h.stop();
    }
}

// ── Stealth Overlay Window & Live Interview Session ──

fn sanitize_scale_factor(scale_factor: f64) -> f64 {
    if scale_factor.is_finite() && scale_factor > 0.25 {
        scale_factor
    } else {
        1.0
    }
}

/// Exact resolved overlay placement in both Win32 physical virtual-desktop coordinates
/// (immune to mixed-DPI multi-monitor ambiguity) and logical DIP coordinates.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedOverlayPlacement {
    pub phys_x: i32,
    pub phys_y: i32,
    pub phys_w: u32,
    pub phys_h: u32,
    pub logical: OverlayBounds,
}

/// Compute logical overlay bounds (x, y, w, h) inside a monitor's physical work area
/// given its DPI scale factor so the overlay NEVER spawns off-screen on HiDPI displays.
pub fn compute_overlay_logical_bounds(
    phys_x: i32,
    phys_y: i32,
    phys_w: u32,
    phys_h: u32,
    scale_factor: f64,
) -> (f64, f64, f64, f64) {
    let scale = sanitize_scale_factor(scale_factor);
    let lx = phys_x as f64 / scale;
    let ly = phys_y as f64 / scale;
    let lw = (phys_w as f64 / scale).max(400.0);
    let lh = (phys_h as f64 / scale).max(400.0);

    let ov_w = 520.0_f64.min((lw - 24.0).max(360.0));
    let ov_h = (lh - 72.0).clamp(480.0, 720.0).min((lh - 24.0).max(360.0));
    let ov_x = (lx + lw - ov_w - 20.0).max(lx + 8.0);
    let ov_y = (ly + 28.0).min((ly + lh - ov_h - 8.0).max(ly + 8.0));
    (ov_x, ov_y, ov_w, ov_h)
}

fn clamp_overlay_placement_to_work_area(
    saved: OverlayBounds,
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
    scale_factor: f64,
) -> ResolvedOverlayPlacement {
    let scale = sanitize_scale_factor(scale_factor);
    let lw = (mon_w as f64 / scale).max(400.0);
    let lh = (mon_h as f64 / scale).max(400.0);

    if !saved.x.is_finite()
        || !saved.y.is_finite()
        || !saved.width.is_finite()
        || !saved.height.is_finite()
        || saved.width <= 0.0
        || saved.height <= 0.0
    {
        return default_overlay_placement_for_area(mon_x, mon_y, mon_w, mon_h, scale);
    }

    let min_w = 340.0_f64.min(lw);
    let max_w = (lw - 16.0).max(min_w);
    let width = saved.width.clamp(min_w, max_w);

    let min_h = 320.0_f64.min(lh);
    let max_h = (lh - 16.0).max(min_h);
    let height = saved.height.clamp(min_h, max_h);

    let phys_w = (width * scale).round().clamp(120.0, mon_w.max(120) as f64) as u32;
    let phys_h = (height * scale).round().clamp(120.0, mon_h.max(120) as f64) as u32;

    let raw_px = saved
        .physical_x
        .unwrap_or_else(|| (saved.x * scale).round() as i32);
    let raw_py = saved
        .physical_y
        .unwrap_or_else(|| (saved.y * scale).round() as i32);

    let max_px = (mon_x + mon_w as i32 - phys_w as i32).max(mon_x);
    let max_py = (mon_y + mon_h as i32 - phys_h as i32).max(mon_y);
    let phys_x = raw_px.clamp(mon_x, max_px);
    let phys_y = raw_py.clamp(mon_y, max_py);

    ResolvedOverlayPlacement {
        phys_x,
        phys_y,
        phys_w,
        phys_h,
        logical: OverlayBounds {
            x: (phys_x as f64 / scale).round(),
            y: (phys_y as f64 / scale).round(),
            width,
            height,
            physical_x: Some(phys_x),
            physical_y: Some(phys_y),
            scale_factor: Some(scale),
        },
    }
}

fn default_overlay_placement_for_area(
    mon_x: i32,
    mon_y: i32,
    mon_w: u32,
    mon_h: u32,
    scale_factor: f64,
) -> ResolvedOverlayPlacement {
    let scale = sanitize_scale_factor(scale_factor);
    let (lx, ly, width, height) =
        compute_overlay_logical_bounds(mon_x, mon_y, mon_w, mon_h, scale);
    let phys_w = (width * scale).round().clamp(120.0, mon_w.max(120) as f64) as u32;
    let phys_h = (height * scale).round().clamp(120.0, mon_h.max(120) as f64) as u32;
    let margin_right = (20.0 * scale).round() as i32;
    let margin_edge = (8.0 * scale).round() as i32;
    let margin_top = (28.0 * scale).round() as i32;
    let max_px = (mon_x + mon_w as i32 - phys_w as i32).max(mon_x);
    let max_py = (mon_y + mon_h as i32 - phys_h as i32).max(mon_y);
    let phys_x = (mon_x + mon_w as i32 - phys_w as i32 - margin_right)
        .max(mon_x + margin_edge)
        .clamp(mon_x, max_px);
    let phys_y = (mon_y + margin_top)
        .min((mon_y + mon_h as i32 - phys_h as i32 - margin_edge).max(mon_y + margin_edge))
        .clamp(mon_y, max_py);
    ResolvedOverlayPlacement {
        phys_x,
        phys_y,
        phys_w,
        phys_h,
        logical: OverlayBounds {
            x: lx,
            y: ly,
            width,
            height,
            physical_x: Some(phys_x),
            physical_y: Some(phys_y),
            scale_factor: Some(scale),
        },
    }
}

/// Clamp saved logical overlay bounds strictly inside a single monitor's physical work area
/// (converted via DPI `scale_factor`) so the overlay can never spawn off-screen or collapsed.
pub fn clamp_overlay_bounds_to_work_area(
    saved: OverlayBounds,
    phys_x: i32,
    phys_y: i32,
    phys_w: u32,
    phys_h: u32,
    scale_factor: f64,
) -> OverlayBounds {
    clamp_overlay_placement_to_work_area(saved, phys_x, phys_y, phys_w, phys_h, scale_factor)
        .logical
}

/// Resolve exact startup overlay placement (both physical Win32 coordinates and logical bounds)
/// from persisted prefs and connected monitors. Uses non-overlapping physical monitor work areas
/// when `physical_x/y` are present so mixed-DPI multi-monitor setups restore with 0px drift.
pub fn resolve_overlay_placement(
    saved: Option<OverlayBounds>,
    available_work_areas: &[(i32, i32, u32, u32, f64)],
    fallback_area: (i32, i32, u32, u32, f64),
) -> ResolvedOverlayPlacement {
    if let Some(bounds) = saved {
        if bounds.x.is_finite()
            && bounds.y.is_finite()
            && bounds.width.is_finite()
            && bounds.height.is_finite()
            && bounds.width > 0.0
            && bounds.height > 0.0
        {
            let matched = if let (Some(px), Some(py)) = (bounds.physical_x, bounds.physical_y) {
                let saved_scale = bounds
                    .scale_factor
                    .map(sanitize_scale_factor)
                    .unwrap_or_else(|| sanitize_scale_factor(fallback_area.4));
                let est_w = (bounds.width * saved_scale).round().max(120.0) as i32;
                let est_h = (bounds.height * saved_scale).round().max(120.0) as i32;
                let cx = px + est_w / 2;
                let cy = py + est_h / 2;

                available_work_areas
                    .iter()
                    .copied()
                    .find(|&(mx, my, mw, mh, _)| {
                        cx >= mx && cx <= mx + mw as i32 && cy >= my && cy <= my + mh as i32
                    })
                    .or_else(|| {
                        available_work_areas
                            .iter()
                            .copied()
                            .filter_map(|area| {
                                let (mx, my, mw, mh, _) = area;
                                let ix = (px + est_w).min(mx + mw as i32) - px.max(mx);
                                let iy = (py + est_h).min(my + mh as i32) - py.max(my);
                                if ix > 0 && iy > 0 {
                                    Some(((ix as i64) * (iy as i64), area))
                                } else {
                                    None
                                }
                            })
                            .max_by_key(|(overlap, _)| *overlap)
                            .map(|(_, area)| area)
                    })
            } else {
                // Legacy logical-only bounds: check fallback monitor first to avoid mixed-DPI overlap ambiguity
                let cx = bounds.x + bounds.width * 0.5;
                let cy = bounds.y + bounds.height * 0.5;
                let in_logical = |area: (i32, i32, u32, u32, f64)| {
                    let s = sanitize_scale_factor(area.4);
                    let lx = area.0 as f64 / s;
                    let ly = area.1 as f64 / s;
                    let lw = (area.2 as f64 / s).max(400.0);
                    let lh = (area.3 as f64 / s).max(400.0);
                    cx >= lx && cx <= lx + lw && cy >= ly && cy <= ly + lh
                };
                if in_logical(fallback_area) {
                    Some(fallback_area)
                } else {
                    available_work_areas.iter().copied().find(|&a| in_logical(a))
                }
            };

            let (mx, my, mw, mh, sf) = matched.unwrap_or(fallback_area);
            return clamp_overlay_placement_to_work_area(bounds, mx, my, mw, mh, sf);
        }
    }
    let (mx, my, mw, mh, sf) = fallback_area;
    default_overlay_placement_for_area(mx, my, mw, mh, sf)
}

/// Resolve startup logical overlay bounds from persisted prefs and connected monitors.
pub fn resolve_overlay_logical_bounds(
    saved: Option<OverlayBounds>,
    available_work_areas: &[(i32, i32, u32, u32, f64)],
    fallback_area: (i32, i32, u32, u32, f64),
) -> OverlayBounds {
    resolve_overlay_placement(saved, available_work_areas, fallback_area).logical
}

fn capture_overlay_logical_bounds(win: &WebviewWindow) -> Option<OverlayBounds> {
    if win.is_minimized().unwrap_or(false) {
        return None;
    }
    let pos = win.outer_position().ok()?;
    let size = win.inner_size().ok()?;
    // Ignore Win32 minimized/offscreen sentinel coordinates (-32000, -32000) or collapsed sizes
    if pos.x <= -16000 || pos.y <= -16000 || size.width < 120 || size.height < 120 {
        return None;
    }
    let scale = sanitize_scale_factor(win.scale_factor().unwrap_or(1.0));
    Some(OverlayBounds {
        x: (pos.x as f64 / scale).round(),
        y: (pos.y as f64 / scale).round(),
        width: (size.width as f64 / scale).round(),
        height: (size.height as f64 / scale).round(),
        physical_x: Some(pos.x),
        physical_y: Some(pos.y),
        scale_factor: Some(scale),
    })
}

fn persist_overlay_bounds_now(app: &AppHandle, state: &AppState) {
    // Supersede any pending debounced save task so it cannot race with synchronous flush
    state.overlay_bounds_save_seq.fetch_add(1, Ordering::AcqRel);
    if let Some(overlay) = app.get_webview_window("overlay") {
        if let Some(bounds) = capture_overlay_logical_bounds(&overlay) {
            let mut store = state.desktop_prefs.write();
            if store.prefs.overlay_bounds != Some(bounds) {
                store.prefs.overlay_bounds = Some(bounds);
                let _ = store.save();
            }
        }
    }
}

fn schedule_overlay_bounds_save(win: &WebviewWindow, state: &AppState) {
    let Some(bounds) = capture_overlay_logical_bounds(win) else {
        return;
    };
    {
        let mut store = state.desktop_prefs.write();
        if store.prefs.overlay_bounds == Some(bounds) {
            return;
        }
        store.prefs.overlay_bounds = Some(bounds);
    }
    let seq = state
        .overlay_bounds_save_seq
        .fetch_add(1, Ordering::AcqRel)
        + 1;
    let seq_ref = state.overlay_bounds_save_seq.clone();
    let prefs_ref = state.desktop_prefs.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        if seq_ref.load(Ordering::Acquire) == seq {
            let _ = prefs_ref.read().save();
        }
    });
}

fn shutdown_background_resources(app: &AppHandle, state: &AppState) {
    if state.is_shutting_down.swap(true, Ordering::AcqRel) {
        return;
    }
    persist_overlay_bounds_now(app, state);
    if let Some(h) = state.meter_handle.lock().take() {
        h.stop();
    }
    let _ = state.realtime.end_session();
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.close();
    }
}

fn ensure_overlay_window(app: &AppHandle, state: &AppState) -> Result<WebviewWindow, String> {
    if let Some(existing) = app.get_webview_window("overlay") {
        let hwnd = window_hwnd(&existing);
        register_own_hwnd(state, hwnd);
        let passive = *state.overlay_passive.lock();
        let ex_clone = existing.clone();
        let _ = existing.run_on_main_thread(move || {
            let _ = ex_clone.set_content_protected(true);
            let _ = apply_capture_stealth(hwnd, true);
            let _ = ex_clone.set_ignore_cursor_events(passive);
            apply_overlay_ex_styles(hwnd, passive, !passive);
            show_overlay_inactive(hwnd);
        });
        return Ok(existing);
    }

    let available_areas: Vec<(i32, i32, u32, u32, f64)> = app
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let wa = m.work_area();
            (
                wa.position.x,
                wa.position.y,
                wa.size.width,
                wa.size.height,
                m.scale_factor(),
            )
        })
        .collect();

    let monitor = app
        .get_webview_window("main")
        .and_then(|w| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let fallback_area = if let Some(mon) = monitor {
        let wa = mon.work_area();
        (
            wa.position.x,
            wa.position.y,
            wa.size.width,
            wa.size.height,
            mon.scale_factor(),
        )
    } else {
        let (wx, wy, ww, wh) = get_primary_work_area();
        (wx, wy, ww.max(1) as u32, wh.max(1) as u32, 1.0)
    };
    let saved_bounds = state.desktop_prefs.read().prefs.overlay_bounds;
    let placement = resolve_overlay_placement(saved_bounds, &available_areas, fallback_area);

    let overlay = WebviewWindowBuilder::new(app, "overlay", WebviewUrl::App("index.html#/overlay".into()))
        .title("Cheat Bluff Live")
        .inner_size(placement.logical.width, placement.logical.height)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .visible(false)
        .build()
        .map_err(|e| format!("创建隐身悬浮窗失败: {}", e))?;

    // Apply exact physical Win32 virtual-desktop placement so mixed-DPI secondary monitors
    // restore with 0px drift (never relying on ambiguous logical-position monitor guessing).
    let target_pos = tauri::PhysicalPosition::new(placement.phys_x, placement.phys_y);
    let target_size = tauri::PhysicalSize::new(placement.phys_w, placement.phys_h);
    let _ = overlay.set_position(target_pos);
    let _ = overlay.set_size(target_size);
    let _ = overlay.set_position(target_pos);

    // Start in interactive mode (user can toggle passive click-through anytime with Ctrl+Alt+I)
    *state.overlay_passive.lock() = false;
    let _ = overlay.set_content_protected(true);
    let hwnd = window_hwnd(&overlay);
    register_own_hwnd(state, hwnd);
    let ov_clone = overlay.clone();
    let _ = overlay.run_on_main_thread(move || {
        let _ = ov_clone.set_position(target_pos);
        let _ = ov_clone.set_size(target_size);
        let _ = ov_clone.set_content_protected(true);
        let _ = apply_capture_stealth(hwnd, true);
        let _ = ov_clone.set_ignore_cursor_events(false);
        apply_overlay_ex_styles(hwnd, false, true);
        show_overlay_inactive(hwnd);
    });
    Ok(overlay)
}

#[tauri::command]
fn start_realtime_interview(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: Option<String>,
    title: Option<String>,
    language: Option<String>,
) -> Result<SessionSnapshot, String> {
    stop_audio_meter(state.clone());
    let snap = state
        .realtime
        .start_session(workspace_id, title, language)
        .map_err(|e| e.to_string())?;
    if let Err(err) = ensure_overlay_window(&app, &state) {
        let _ = state.realtime.end_session();
        return Err(err);
    }
    // Hide main window during active live interview to stay clean & stealthy
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.hide();
    }
    Ok(snap)
}

#[tauri::command]
fn end_realtime_interview(app: AppHandle, state: State<'_, AppState>) -> Result<SessionSnapshot, String> {
    persist_overlay_bounds_now(&app, &state);
    let snap = state.realtime.end_session().map_err(|e| e.to_string())?;
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.close();
    }
    if let Some(main_win) = app.get_webview_window("main") {
        let _ = main_win.show();
        let _ = main_win.unminimize();
        let _ = main_win.set_focus();
    }
    Ok(snap)
}

#[tauri::command]
fn get_realtime_snapshot(state: State<'_, AppState>) -> SessionSnapshot {
    state.realtime.snapshot()
}

#[tauri::command]
fn update_realtime_settings(
    state: State<'_, AppState>,
    automation_mode: Option<String>,
    answer_length: Option<String>,
    screen_preread_enabled: Option<bool>,
) -> SessionSnapshot {
    state
        .realtime
        .update_settings(automation_mode, answer_length, screen_preread_enabled)
}

#[tauri::command]
async fn trigger_realtime_answer(
    state: State<'_, AppState>,
    input: TriggerAnswerInput,
) -> Result<String, String> {
    state
        .realtime
        .trigger_answer(input)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn cancel_realtime_answer(state: State<'_, AppState>) {
    state.realtime.cancel_active_answer();
}

#[tauri::command]
fn set_overlay_passive(app: AppHandle, state: State<'_, AppState>, passive: bool) -> bool {
    *state.overlay_passive.lock() = passive;
    if let Some(overlay) = app.get_webview_window("overlay") {
        let hwnd = window_hwnd(&overlay);
        let ov_clone = overlay.clone();
        let _ = overlay.run_on_main_thread(move || {
            let _ = ov_clone.set_ignore_cursor_events(passive);
            apply_overlay_ex_styles(hwnd, passive, !passive);
        });
    }
    let _ = app.emit("overlay:mode-changed", json!({ "passive": passive }));
    passive
}

#[tauri::command]
fn get_overlay_passive(state: State<'_, AppState>) -> bool {
    *state.overlay_passive.lock()
}

#[tauri::command]
fn quit_application(app: AppHandle, state: State<'_, AppState>) {
    shutdown_background_resources(&app, &state);
    app.exit(0);
}

// ── Workspaces & Preparation Rehearsal ──

#[tauri::command]
fn list_workspaces(state: State<'_, AppState>) -> Vec<WorkspaceRecord> {
    let mut ws = state.store.read().state.workspaces.clone();
    ws.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    ws
}

#[tauri::command]
fn create_workspace(
    state: State<'_, AppState>,
    name: Option<String>,
    personal_profile_id: Option<String>,
) -> Result<WorkspaceRecord, String> {
    state
        .store
        .write()
        .create_workspace(name, personal_profile_id)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_workspace_detail(state: State<'_, AppState>, workspace_id: String) -> Result<Value, String> {
    let st = state.store.read();
    let ws = st
        .state
        .workspaces
        .iter()
        .find(|w| w.id == workspace_id)
        .cloned()
        .ok_or_else(|| "准备空间不存在。".to_string())?;
    let (resume_text, jd_text) = st.workspace_resume_and_jd(Some(&workspace_id));
    let history = st
        .state
        .workspace_histories
        .get(&workspace_id)
        .cloned()
        .unwrap_or_else(|| json!({ "messages": [] }));
    Ok(json!({
        "workspace": ws,
        "resumeText": resume_text,
        "jdText": jd_text,
        "history": history,
    }))
}

#[tauri::command]
fn save_workspace_materials(
    state: State<'_, AppState>,
    workspace_id: String,
    name: Option<String>,
    personal_profile_id: Option<String>,
    resume_text: Option<String>,
    jd_text: Option<String>,
) -> Result<(), String> {
    let mut st = state.store.write();
    let now = iso_now();
    if let Some(ws) = st.state.workspaces.iter_mut().find(|w| w.id == workspace_id) {
        if let Some(n) = name {
            if !n.trim().is_empty() {
                ws.name = n.trim().to_string();
            }
        }
        if personal_profile_id.is_some() {
            ws.personal_profile_id = personal_profile_id;
        }
        ws.updated_at = now.clone();
    }
    let entry = st
        .state
        .workspace_materials
        .entry(workspace_id)
        .or_insert_with(|| json!({ "hydrated": {} }));
    if !entry.is_object() {
        *entry = json!({ "hydrated": {} });
    }
    if let Some(obj) = entry.as_object_mut() {
        let hydrated = obj
            .entry("hydrated")
            .or_insert_with(|| json!({}));
        if let Some(hobj) = hydrated.as_object_mut() {
            if let Some(rt) = resume_text {
                hobj.insert(
                    "resume".to_string(),
                    json!({ "id": Uuid::new_v4().to_string(), "rawContent": rt, "updatedAt": now }),
                );
            }
            if let Some(jt) = jd_text {
                hobj.insert(
                    "jobDescription".to_string(),
                    json!({ "id": Uuid::new_v4().to_string(), "rawContent": jt, "updatedAt": now }),
                );
            }
        }
    }
    st.save().map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_workspace(state: State<'_, AppState>, workspace_id: String) -> Result<(), String> {
    let mut st = state.store.write();
    st.state.workspaces.retain(|w| w.id != workspace_id);
    st.state.workspace_materials.remove(&workspace_id);
    st.state.workspace_histories.remove(&workspace_id);
    st.save().map_err(|e| e.to_string())
}

#[tauri::command]
fn extract_local_file(path: String) -> Result<Value, String> {
    let bytes = fs::read(&path).map_err(|e| format!("读取文件失败: {}", e))?;
    let name = std::path::Path::new(&path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let doc = extract_document_bytes(&bytes, name, None).map_err(|e| e.to_string())?;
    Ok(json!(doc))
}

#[tauri::command]
async fn workspace_chat_send(
    app: AppHandle,
    state: State<'_, AppState>,
    workspace_id: String,
    prompt: String,
) -> Result<String, String> {
    let creds = state
        .ai_settings
        .read()
        .resolve_credentials()
        .map_err(|e| e.to_string())?;
    let (profile_id, profile_ctx, resume, jd, prev_msgs) = {
        let st = state.store.read();
        let pid = st
            .state
            .workspaces
            .iter()
            .find(|w| w.id == workspace_id)
            .and_then(|w| w.personal_profile_id.clone());
        let p_ctx = st.format_profile_context(pid.as_deref());
        let (r, j) = st.workspace_resume_and_jd(Some(&workspace_id));
        let hist: Vec<(String, String)> = st
            .state
            .workspace_histories
            .get(&workspace_id)
            .and_then(|h| h.get("messages"))
            .and_then(|m| m.as_array())
            .map(|arr| {
                arr.iter()
                    .rev()
                    .take(6)
                    .rev()
                    .filter_map(|m| {
                        Some((
                            m.get("role")?.as_str()?.to_string(),
                            m.get("content")?.as_str()?.to_string(),
                        ))
                    })
                    .collect()
            })
            .unwrap_or_default();
        (pid, p_ctx, r, j, hist)
    };

    let hits = {
        let st = state.store.read();
        let idx = state.knowledge.read();
        let allowed = resolve_allowed_document_ids(&st, &idx, profile_id.as_deref());
        idx.search_fast(&prompt, allowed.as_ref(), 5)
    };
    let ev_block = hits
        .iter()
        .map(|h| {
            format!(
                "[{}]\n{}",
                h.title,
                h.content.chars().take(600).collect::<String>()
            )
        })
        .collect::<Vec<_>>()
        .join("\n\n");

    let mut messages = vec![ChatMessage {
        role: "system".to_string(),
        content: build_preparation_system_prompt("zh-CN", &prompt),
    }];
    for (r, c) in prev_msgs {
        messages.push(ChatMessage { role: r, content: c });
    }
    let mut ctx_parts = Vec::new();
    if !profile_ctx.is_empty() {
        ctx_parts.push(profile_ctx);
    }
    if !resume.is_empty() {
        ctx_parts.push(format!("简历：\n{}", resume.chars().take(2800).collect::<String>()));
    }
    if !jd.is_empty() {
        ctx_parts.push(format!("岗位 JD：\n{}", jd.chars().take(1800).collect::<String>()));
    }
    if !ev_block.is_empty() {
        ctx_parts.push(format!("知识库证据：\n{}", ev_block));
    }
    ctx_parts.push(prompt.clone());
    messages.push(ChatMessage {
        role: "user".to_string(),
        content: ctx_parts.join("\n\n"),
    });

    let turn_id = Uuid::new_v4().to_string();
    let app_clone = app.clone();
    let tid = turn_id.clone();
    let wid = workspace_id.clone();
    let reply = state
        .ai_client
        .complete_stream(
            &creds,
            CompletionRequest {
                messages,
                image: None,
                use_fast_model: false,
                max_tokens: Some(creds.max_answer_tokens.max(1600)),
                temperature: 0.3,
            },
            CancellationToken::new(),
            |delta| {
                let _ = app_clone.emit(
                    "workspace:chat-delta",
                    json!({ "workspaceId": wid, "turnId": tid, "delta": delta }),
                );
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    // Persist turn into workspace history
    {
        let now = iso_now();
        let mut st = state.store.write();
        let hist = st
            .state
            .workspace_histories
            .entry(workspace_id)
            .or_insert_with(|| json!({ "runs": [], "messages": [], "attachments": [] }));
        if let Some(arr) = hist.get_mut("messages").and_then(|v| v.as_array_mut()) {
            arr.push(json!({ "id": Uuid::new_v4().to_string(), "role": "user", "content": prompt, "createdAt": now }));
            arr.push(json!({ "id": turn_id, "role": "assistant", "content": reply, "createdAt": now }));
        }
        st.save().map_err(|e| e.to_string())?;
    }
    Ok(reply)
}

// ── Personal Library (Profiles, Sources, Cards, Curated Packages, Retrieval Playground) ──

#[tauri::command]
fn get_personal_library(state: State<'_, AppState>, profile_id: Option<String>) -> Value {
    let st = state.store.read();
    let lib = &st.state.personal_library;
    let active_id = profile_id
        .or_else(|| lib.active_profile_id.clone())
        .or_else(|| lib.profiles.first().map(|p| p.id.clone()));
    let profile = active_id
        .as_deref()
        .and_then(|id| lib.profiles.iter().find(|p| p.id == id))
        .cloned();
    let sources: Vec<&PersonalSource> = lib
        .sources
        .iter()
        .filter(|s| active_id.as_deref() == Some(s.profile_id.as_str()) && s.deleted_at.is_none())
        .collect();
    let source_ids: std::collections::HashSet<&str> = sources.iter().map(|s| s.id.as_str()).collect();
    let cards: Vec<&PersonalCard> = lib
        .cards
        .iter()
        .filter(|c| {
            active_id.as_deref() == Some(c.profile_id.as_str())
                && (source_ids.contains(c.source_id.as_str()) || c.source_id.is_empty())
        })
        .collect();
    let feedback: Vec<&PersonalFeedback> = lib
        .feedback
        .iter()
        .filter(|f| active_id.as_deref() == Some(f.profile_id.as_str()))
        .collect();

    json!({
        "profiles": lib.profiles,
        "activeProfileId": active_id,
        "profile": profile,
        "sources": sources,
        "cards": cards,
        "feedback": feedback,
        "indexedDocuments": state.knowledge.read().document_count(),
        "indexedChunks": state.knowledge.read().chunk_count(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveProfileInput {
    id: Option<String>,
    name: String,
    target_role: Option<String>,
    background: Option<String>,
    confirmed_experience: Option<String>,
}

#[tauri::command]
fn save_personal_profile(state: State<'_, AppState>, input: SaveProfileInput) -> Result<PersonalProfile, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("请填写个人档案名称。".to_string());
    }
    let now = iso_now();
    let mut st = state.store.write();
    let profile = if let Some(id) = input.id {
        if let Some(p) = st
            .state
            .personal_library
            .profiles
            .iter_mut()
            .find(|p| p.id == id)
        {
            p.name = name;
            if let Some(r) = input.target_role {
                p.target_role = r;
            }
            if let Some(b) = input.background {
                p.background = b;
            }
            if let Some(e) = input.confirmed_experience {
                p.confirmed_experience = e;
            }
            p.updated_at = now;
            p.clone()
        } else {
            return Err("档案不存在。".to_string());
        }
    } else {
        let p = PersonalProfile {
            id: Uuid::new_v4().to_string(),
            name,
            role: None,
            target_role: input.target_role.unwrap_or_default(),
            background: input.background.unwrap_or_default(),
            confirmed_experience: input.confirmed_experience.unwrap_or_default(),
            default_resume: None,
            created_at: now.clone(),
            updated_at: now,
            extra: Map::new(),
        };
        st.state.personal_library.active_profile_id = Some(p.id.clone());
        st.state.personal_library.profiles.push(p.clone());
        p
    };
    st.save().map_err(|e| e.to_string())?;
    Ok(profile)
}

#[tauri::command]
fn set_active_profile(state: State<'_, AppState>, profile_id: String) -> Result<(), String> {
    let mut st = state.store.write();
    if !st
        .state
        .personal_library
        .profiles
        .iter()
        .any(|p| p.id == profile_id)
    {
        return Err("档案不存在。".to_string());
    }
    st.state.personal_library.active_profile_id = Some(profile_id);
    st.save().map_err(|e| e.to_string())
}

#[tauri::command]
fn import_personal_files(
    state: State<'_, AppState>,
    profile_id: String,
    paths: Vec<String>,
    relationship: Option<String>,
) -> Result<Value, String> {
    let rel = relationship.unwrap_or_else(|| "mine".to_string());
    let mut imported = 0usize;
    let mut skipped = 0usize;
    let now = iso_now();
    let mut batch: Vec<(String, Option<String>, String)> = Vec::new();

    for path_str in paths {
        let path = std::path::Path::new(&path_str);
        if path.is_dir() {
            match scan_folder_safe(path) {
                Ok(scanned) => {
                    skipped += scanned.skipped_count;
                    for f in scanned.files {
                        batch.push((f.name, Some(f.relative_path), f.text));
                    }
                }
                Err(_) => skipped += 1,
            }
        } else if let Ok(bytes) = fs::read(path) {
            let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file");
            match extract_document_bytes(&bytes, name, None) {
                Ok(doc) => batch.push((doc.title, Some(path_str), doc.text)),
                Err(_) => skipped += 1,
            }
        } else {
            skipped += 1;
        }
    }

    if !batch.is_empty() {
        let mut staged_docs: Vec<(String, String, String)> = Vec::new();
        {
            let mut st = state.store.write();
            for (name, path_opt, content) in batch {
                let hash = sha256_hex(content.as_bytes());
                let src_id = Uuid::new_v4().to_string();
                if st.save_personal_source_content(&src_id, &hash, &content).is_ok() {
                    st.state.personal_library.sources.push(PersonalSource {
                        id: src_id.clone(),
                        profile_id: profile_id.clone(),
                        name: name.clone(),
                        path: path_opt,
                        content_hash: hash,
                        relationship: rel.clone(),
                        char_count: Some(content.chars().count()),
                        batch_count: Some(1),
                        deleted_at: None,
                        created_at: now.clone(),
                        updated_at: now.clone(),
                        extra: Map::new(),
                    });
                    staged_docs.push((src_id, name, content));
                    imported += 1;
                } else {
                    skipped += 1;
                }
            }
            if imported > 0 {
                st.save().map_err(|e| e.to_string())?;
            }
        }
        if !staged_docs.is_empty() {
            let mut idx = state.knowledge.write();
            for (src_id, name, content) in staged_docs {
                let _ = idx.stage_text_document(
                    format!("source-{}", src_id),
                    Some(format!("personal-profile-{}", profile_id)),
                    name,
                    &content,
                    "personal-source",
                    json!({ "profileId": profile_id, "relationship": rel }),
                    None,
                    None,
                );
            }
            idx.commit_staged().map_err(|e| e.to_string())?;
        }
    }
    Ok(json!({ "imported": imported, "skipped": skipped }))
}

fn ingest_single_source(
    state: &State<'_, AppState>,
    profile_id: &str,
    name: &str,
    path: Option<&str>,
    content: &str,
    relationship: &str,
    now: &str,
) -> Result<(), String> {
    let hash = sha256_hex(content.as_bytes());
    let src_id = Uuid::new_v4().to_string();
    {
        let mut st = state.store.write();
        st.save_personal_source_content(&src_id, &hash, content)
            .map_err(|e| e.to_string())?;
        st.state.personal_library.sources.push(PersonalSource {
            id: src_id.clone(),
            profile_id: profile_id.to_string(),
            name: name.to_string(),
            path: path.map(|s| s.to_string()),
            content_hash: hash,
            relationship: relationship.to_string(),
            char_count: Some(content.chars().count()),
            batch_count: Some(1),
            deleted_at: None,
            created_at: now.to_string(),
            updated_at: now.to_string(),
            extra: Map::new(),
        });
        st.save().map_err(|e| e.to_string())?;
    }
    state
        .knowledge
        .write()
        .index_text_document(
            format!("source-{}", src_id),
            Some(format!("personal-profile-{}", profile_id)),
            name.to_string(),
            content,
            "personal-source",
            json!({ "profileId": profile_id, "relationship": relationship }),
            None,
            None,
        )
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn import_personal_text(
    state: State<'_, AppState>,
    profile_id: String,
    name: String,
    content: String,
    relationship: Option<String>,
) -> Result<(), String> {
    if content.trim().is_empty() {
        return Err("内容不能为空。".to_string());
    }
    let now = iso_now();
    ingest_single_source(
        &state,
        &profile_id,
        if name.trim().is_empty() { "粘贴材料" } else { name.trim() },
        None,
        content.trim(),
        relationship.as_deref().unwrap_or("mine"),
        &now,
    )
}

#[tauri::command]
fn import_curated_package_file(
    state: State<'_, AppState>,
    profile_id: String,
    path: String,
) -> Result<Value, String> {
    let raw = fs::read_to_string(&path).map_err(|e| format!("读取知识包失败: {}", e))?;
    let mut st = state.store.write();
    let mut idx = state.knowledge.write();
    let (sources, cards) =
        import_curated_package(&mut st, &mut idx, &profile_id, &raw).map_err(|e| e.to_string())?;
    Ok(json!({ "sources": sources, "cards": cards }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveCardInput {
    id: Option<String>,
    profile_id: String,
    title: String,
    question: String,
    summary: String,
    project: Option<String>,
    kind: Option<String>,
    status: Option<String>,
    spoken_quick: Option<String>,
    spoken_standard: Option<String>,
    spoken_deep: Option<String>,
    tags: Option<Vec<String>>,
    follow_ups: Option<Vec<String>>,
}

#[tauri::command]
fn save_personal_card(state: State<'_, AppState>, input: SaveCardInput) -> Result<PersonalCard, String> {
    let now = iso_now();
    let spoken = if input.spoken_quick.is_some()
        || input.spoken_standard.is_some()
        || input.spoken_deep.is_some()
    {
        Some(SpokenAnswers {
            quick: input.spoken_quick.filter(|s| !s.trim().is_empty()),
            standard: input.spoken_standard.filter(|s| !s.trim().is_empty()),
            deep: input.spoken_deep.filter(|s| !s.trim().is_empty()),
        })
    } else {
        None
    };

    let card = {
        let mut st = state.store.write();
        if let Some(id) = input.id {
            let c = st
                .state
                .personal_library
                .cards
                .iter_mut()
                .find(|c| c.id == id)
                .ok_or_else(|| "卡片不存在。".to_string())?;
            c.title = input.title;
            c.question = input.question;
            c.summary = input.summary;
            if input.project.is_some() {
                c.project = input.project;
            }
            if let Some(k) = input.kind {
                c.kind = k;
            }
            if let Some(s) = input.status {
                c.status = s;
            }
            if spoken.is_some() {
                c.spoken_answers = spoken;
            }
            if let Some(t) = input.tags {
                c.tags = t;
            }
            if let Some(f) = input.follow_ups {
                c.follow_ups = f;
            }
            c.updated_at = now;
            let cloned = c.clone();
            st.save().map_err(|e| e.to_string())?;
            cloned
        } else {
            let c = PersonalCard {
                id: Uuid::new_v4().to_string(),
                profile_id: input.profile_id,
                source_id: String::new(),
                source_hash: String::new(),
                title: input.title,
                summary: input.summary,
                quote: String::new(),
                question: input.question,
                project: input.project,
                kind: input.kind.unwrap_or_else(|| "knowledge".to_string()),
                category: "technology".to_string(),
                status: input.status.unwrap_or_else(|| "ready".to_string()),
                contribution_status: None,
                relationship: Some("mine".to_string()),
                origin: Some("manual".to_string()),
                spoken_answers: spoken,
                aliases: Vec::new(),
                follow_ups: input.follow_ups.unwrap_or_default(),
                uncertainties: Vec::new(),
                tags: input.tags.unwrap_or_default(),
                evidence: None,
                line_start: None,
                line_end: None,
                created_at: now.clone(),
                updated_at: now,
                extra: Map::new(),
            };
            st.state.personal_library.cards.push(c.clone());
            st.save().map_err(|e| e.to_string())?;
            c
        }
    };
    let _ = state.knowledge.write().upsert_personal_card(&card);
    Ok(card)
}

#[tauri::command]
fn delete_personal_source(state: State<'_, AppState>, source_id: String) -> Result<(), String> {
    let now = iso_now();
    let invalidated_cards: Vec<String> = {
        let mut st = state.store.write();
        if let Some(src) = st
            .state
            .personal_library
            .sources
            .iter_mut()
            .find(|s| s.id == source_id)
        {
            src.deleted_at = Some(now);
        }
        let mut ids = Vec::new();
        for c in &mut st.state.personal_library.cards {
            if c.source_id == source_id {
                c.status = "stale".to_string();
                ids.push(format!("personal-{}", c.id));
            }
        }
        st.save().map_err(|e| e.to_string())?;
        ids
    };
    let mut idx = state.knowledge.write();
    let _ = idx.remove_document(&format!("source-{}", source_id));
    for cid in invalidated_cards {
        let _ = idx.remove_document(&cid);
    }
    Ok(())
}

#[tauri::command]
fn search_knowledge_playground(state: State<'_, AppState>, query: String, limit: Option<usize>) -> Vec<SearchHit> {
    state
        .knowledge
        .read()
        .search_fast(&query, None, limit.unwrap_or(8).clamp(1, 30))
}

// ── Interview Records & Export ──

#[tauri::command]
fn list_interviews(state: State<'_, AppState>, include_deleted: Option<bool>) -> Vec<InterviewRecord> {
    let inc = include_deleted.unwrap_or(false);
    let mut list: Vec<InterviewRecord> = state
        .store
        .read()
        .state
        .interviews
        .iter()
        .filter(|i| inc || i.deleted_at.is_none())
        .cloned()
        .collect();
    list.sort_by(|a, b| b.start_at.cmp(&a.start_at));
    list
}

#[tauri::command]
fn update_interview_record(
    state: State<'_, AppState>,
    id: String,
    title: Option<String>,
    review_notes: Option<String>,
    soft_delete: Option<bool>,
    restore: Option<bool>,
) -> Result<InterviewRecord, String> {
    let mut st = state.store.write();
    let iv = st
        .state
        .interviews
        .iter_mut()
        .find(|i| i.id == id)
        .ok_or_else(|| "面试记录不存在。".to_string())?;
    if let Some(t) = title {
        if !t.trim().is_empty() {
            iv.title = t.trim().to_string();
        }
    }
    if let Some(notes) = review_notes {
        iv.review_notes = Some(notes);
    }
    if soft_delete == Some(true) {
        iv.deleted_at = Some(iso_now());
    }
    if restore == Some(true) {
        iv.deleted_at = None;
    }
    iv.updated_at = iso_now();
    let cloned = iv.clone();
    st.save().map_err(|e| e.to_string())?;
    Ok(cloned)
}

#[tauri::command]
fn export_interview_file(
    state: State<'_, AppState>,
    id: String,
    format: String,
    output_path: String,
) -> Result<String, String> {
    let st = state.store.read();
    let rec = st.get_interview(&id).map_err(|e| e.to_string())?;
    let content = match format.as_str() {
        "markdown" | "md" => build_interview_export_markdown(rec),
        "json" => serde_json::to_string_pretty(rec).map_err(|e| e.to_string())?,
        _ => build_interview_export_html(rec),
    };
    fs::write(&output_path, content.as_bytes()).map_err(|e| format!("写入导出文件失败: {}", e))?;
    Ok(output_path)
}

#[tauri::command]
fn transfer_interview_to_feedback(state: State<'_, AppState>, interview_id: String) -> Result<PersonalFeedback, String> {
    let mut st = state.store.write();
    let rec = st
        .get_interview(&interview_id)
        .map_err(|e| e.to_string())?
        .clone();
    let pid = rec
        .personal_profile_id
        .clone()
        .or_else(|| st.default_personal_profile_id())
        .ok_or_else(|| "请先创建个人档案。".to_string())?;
    let digest = build_review_digest(&rec);
    let fb = PersonalFeedback {
        id: Uuid::new_v4().to_string(),
        profile_id: pid,
        role: rec.title.clone(),
        questions: digest.questions.join("\n"),
        notes: rec.review_notes.unwrap_or_default(),
        source_interview_id: Some(interview_id),
        created_at: iso_now(),
        extra: Map::new(),
    };
    st.state.personal_library.feedback.push(fb.clone());
    st.save().map_err(|e| e.to_string())?;
    Ok(fb)
}

// ── Study Coach & Budget ──

#[tauri::command]
fn study_coach_jd_readiness(
    state: State<'_, AppState>,
    profile_id: Option<String>,
    jd_text: String,
) -> Result<JdReadinessReport, String> {
    if jd_text.trim().is_empty() {
        return Err("请先粘贴岗位 JD 文本。".to_string());
    }
    let st = state.store.read();
    let pid = profile_id.or_else(|| st.default_personal_profile_id());
    let cards: Vec<&PersonalCard> = pid
        .as_deref()
        .map(|p| st.usable_cards_for_profile(p))
        .unwrap_or_default();
    Ok(analyze_jd_readiness(&cards, &jd_text))
}

#[tauri::command]
fn study_coach_card_cues(state: State<'_, AppState>, card_id: String) -> Result<StudyCues, String> {
    let st = state.store.read();
    let card = st
        .state
        .personal_library
        .cards
        .iter()
        .find(|c| c.id == card_id)
        .ok_or_else(|| "知识卡不存在。".to_string())?;
    Ok(build_study_cues(card))
}

#[tauri::command]
fn study_coach_review_digest(
    state: State<'_, AppState>,
    interview_id: String,
) -> Result<InterviewReviewDigest, String> {
    let st = state.store.read();
    let rec = st.get_interview(&interview_id).map_err(|e| e.to_string())?;
    Ok(build_review_digest(rec))
}

#[tauri::command]
fn get_budget_estimate(state: State<'_, AppState>) -> BudgetEstimate {
    state.budget.read().snapshot()
}

#[tauri::command]
fn set_manual_budget_balance(state: State<'_, AppState>, amount: f64) -> Result<BudgetEstimate, String> {
    state
        .budget
        .write()
        .set_manual_balance(amount)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn save_budget_assumptions(
    state: State<'_, AppState>,
    assumptions: BudgetAssumptions,
) -> Result<BudgetEstimate, String> {
    state
        .budget
        .write()
        .save_assumptions(assumptions)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn save_billing_credentials(
    state: State<'_, AppState>,
    access_key_id: String,
    access_key_secret: String,
) -> Result<BudgetEstimate, String> {
    state
        .budget
        .write()
        .save_billing_credentials(&access_key_id, &access_key_secret)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn query_aliyun_balance(state: State<'_, AppState>) -> Result<BudgetEstimate, String> {
    let body = state
        .budget
        .read()
        .build_signed_balance_body()
        .map_err(|e| e.to_string())?;
    let client = reqwest::Client::new();
    let resp = client
        .post("https://business.aliyuncs.com/")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("查询阿里云余额失败: {}", e))?;
    let val: Value = resp.json().await.map_err(|e| format!("响应解析失败: {}", e))?;
    let amt_str = val
        .pointer("/Data/AvailableCashAmount")
        .or_else(|| val.pointer("/Data/AvailableAmount"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| {
            val.get("Message")
                .and_then(|v| v.as_str())
                .unwrap_or("账单接口未返回可用余额。")
                .to_string()
        })?;
    let parsed: f64 = amt_str
        .replace(',', "")
        .parse()
        .map_err(|_| "余额数值格式异常。".to_string())?;
    state
        .budget
        .write()
        .set_aliyun_balance(parsed)
        .map_err(|e| e.to_string())
}

// ── Global Shortcuts Registration ──

fn register_global_shortcuts(app: &AppHandle) {
    // Use non-conflicting Ctrl+Alt+* shortcuts so bare Alt+1/2/3 and Alt+D
    // never hijack browser tabs, explorer address bars, or IDE keybindings!
    let bindings: &[(Shortcut, &'static str)] = &[
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyI),
            "toggle-interaction",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyA),
            "trigger-answer",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyS),
            "screenshot-answer",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyH),
            "toggle-visibility",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Digit1),
            "length-quick",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Digit2),
            "length-standard",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Digit3),
            "length-deep",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyD),
            "deep-dive",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyX),
            "toggle-auto",
        ),
        (
            Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyC),
            "cancel-answer",
        ),
        (
            Shortcut::new(
                Some(Modifiers::CONTROL | Modifiers::ALT | Modifiers::SHIFT),
                Code::KeyQ,
            ),
            "panic-quit",
        ),
    ];

    for (shortcut, action) in bindings {
        let action_name = *action;
        let _ = app
            .global_shortcut()
            .on_shortcut(*shortcut, move |app_handle, _sc, event| {
                if event.state() != ShortcutState::Pressed {
                    return;
                }
                let Some(state) = app_handle.try_state::<AppState>() else {
                    return;
                };
                match action_name {
                    "panic-quit" => {
                        shutdown_background_resources(app_handle, &state);
                        app_handle.exit(0);
                    }
                    "toggle-interaction" => {
                        let next = !*state.overlay_passive.lock();
                        *state.overlay_passive.lock() = next;
                        if let Some(overlay) = app_handle.get_webview_window("overlay") {
                            let hwnd = window_hwnd(&overlay);
                            let ov_clone = overlay.clone();
                            let _ = overlay.run_on_main_thread(move || {
                                let _ = ov_clone.set_ignore_cursor_events(next);
                                apply_overlay_ex_styles(hwnd, next, !next);
                            });
                        }
                        let _ = app_handle.emit("overlay:mode-changed", json!({ "passive": next }));
                    }
                    "toggle-visibility" => {
                        if let Some(overlay) = app_handle.get_webview_window("overlay") {
                            if overlay.is_visible().unwrap_or(false) {
                                let _ = overlay.hide();
                            } else {
                                let hwnd = window_hwnd(&overlay);
                                let _ = overlay.run_on_main_thread(move || {
                                    show_overlay_inactive(hwnd);
                                });
                            }
                        }
                    }
                    "length-quick" | "length-standard" | "length-deep" => {
                        if !state.realtime.snapshot().active {
                            return;
                        }
                        let len = action_name.strip_prefix("length-").unwrap_or("standard");
                        let _ = state
                            .realtime
                            .update_settings(None, Some(len.to_string()), None);
                        let _ = app_handle.emit("shortcut:action", json!({ "action": action_name }));
                    }
                    "toggle-auto" => {
                        let snap = state.realtime.snapshot();
                        if !snap.active {
                            return;
                        }
                        let next = if snap.automation_mode == "auto" {
                            "manual"
                        } else {
                            "auto"
                        };
                        let _ = state
                            .realtime
                            .update_settings(Some(next.to_string()), None, None);
                    }
                    "cancel-answer" => {
                        if state.realtime.snapshot().active {
                            state.realtime.cancel_active_answer();
                        }
                    }
                    other => {
                        if state.realtime.snapshot().active {
                            let _ = app_handle.emit("shortcut:action", json!({ "action": other }));
                        }
                    }
                }
            });
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter("info,cheat_bluff=debug")
        .init();

    let user_data_dir = resolve_user_data_dir();
    let os_crypt = OsCryptStore::initialize(&user_data_dir)
        .expect("Failed to initialize Windows DPAPI/OSCrypt storage");
    let replica_dir = user_data_dir.join("replica-service");
    let data_cipher = LocalDataCipher::initialize(
        replica_dir.join("protected-data-key.json"),
        &os_crypt,
    )
    .expect("Failed to initialize encrypted local data key");

    let store = Arc::new(RwLock::new(
        ReplicaDataStore::initialize(replica_dir.clone(), data_cipher.clone())
            .expect("Failed to initialize encrypted ReplicaDataStore"),
    ));
    let knowledge = Arc::new(RwLock::new(
        KnowledgeIndex::initialize(replica_dir.join("knowledge-index.json"), data_cipher)
            .expect("Failed to initialize encrypted KnowledgeIndex"),
    ));
    let ai_settings = Arc::new(RwLock::new(AiSettingsStore::load(
        user_data_dir.join("ai-settings.json"),
        os_crypt.clone(),
    )));
    let desktop_prefs = Arc::new(RwLock::new(DesktopPrefsStore::load(
        user_data_dir.join("cheater-desktop-v1.json"),
    )));
    let budget = Arc::new(RwLock::new(InterviewBudgetStore::load(
        user_data_dir.join("interview-budget.json"),
        os_crypt,
    )));
    let ai_client = AiClient::new();
    let own_hwnds = Arc::new(Mutex::new(Vec::new()));

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_shell::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            let realtime = Arc::new(RealtimeManager::new(
                handle.clone(),
                store.clone(),
                knowledge.clone(),
                ai_settings.clone(),
                desktop_prefs.clone(),
                ai_client.clone(),
                own_hwnds.clone(),
            ));

            let app_state = AppState {
                user_data_dir,
                store,
                knowledge,
                ai_settings,
                desktop_prefs,
                budget,
                ai_client,
                realtime,
                overlay_passive: Arc::new(Mutex::new(false)),
                own_hwnds,
                meter_handle: Arc::new(Mutex::new(None)),
                overlay_bounds_save_seq: Arc::new(AtomicU64::new(0)),
                is_shutting_down: Arc::new(AtomicBool::new(false)),
            };

            let _ = enforce_window_stealth(&handle, &app_state);
            app.manage(app_state);
            register_global_shortcuts(&handle);
            // Re-apply capture stealth shortly after the native Win32 window becomes visible
            let delayed_handle = handle.clone();
            std::thread::spawn(move || {
                for delay_ms in [150u64, 500, 1200] {
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                    if let Some(st) = delayed_handle.try_state::<AppState>() {
                        if st.is_shutting_down.load(Ordering::Acquire) {
                            break;
                        }
                        let _ = enforce_window_stealth(&delayed_handle, &st);
                    } else {
                        break;
                    }
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            let label = window.label();
            match event {
                tauri::WindowEvent::Focused(true) | tauri::WindowEvent::Resized(_) => {
                    if let Some(state) = window.try_state::<AppState>() {
                        if let Some(wv) = window.app_handle().get_webview_window(label) {
                            let hwnd = window_hwnd(&wv);
                            register_own_hwnd(&state, hwnd);
                            if label == "overlay" {
                                let _ = wv.set_content_protected(true);
                                let _ = apply_capture_stealth(hwnd, true);
                                let passive = *state.overlay_passive.lock();
                                apply_overlay_ex_styles(hwnd, passive, !passive);
                                if matches!(event, tauri::WindowEvent::Resized(_)) {
                                    schedule_overlay_bounds_save(&wv, &state);
                                }
                            } else {
                                let enabled = state
                                    .desktop_prefs
                                    .read()
                                    .prefs
                                    .stealth
                                    .main_window_hidden_from_capture;
                                let _ = wv.set_content_protected(enabled);
                                let _ = apply_capture_stealth(hwnd, enabled);
                            }
                        }
                    }
                }
                tauri::WindowEvent::Moved(_) if label == "overlay" => {
                    if let Some(state) = window.try_state::<AppState>() {
                        if let Some(wv) = window.app_handle().get_webview_window("overlay") {
                            schedule_overlay_bounds_save(&wv, &state);
                        }
                    }
                }
                tauri::WindowEvent::CloseRequested { .. } if label == "overlay" => {
                    if let Some(state) = window.try_state::<AppState>() {
                        persist_overlay_bounds_now(window.app_handle(), &state);
                    }
                }
                tauri::WindowEvent::Destroyed if label == "overlay" => {
                    let shutting_down = if let Some(state) = window.try_state::<AppState>() {
                        let _ = state.realtime.end_session();
                        state.is_shutting_down.load(Ordering::Acquire)
                    } else {
                        false
                    };
                    if !shutting_down {
                        if let Some(main_win) = window.app_handle().get_webview_window("main") {
                            let _ = main_win.show();
                        }
                    }
                }
                tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed
                    if label == "main" =>
                {
                    if let Some(state) = window.try_state::<AppState>() {
                        shutdown_background_resources(window.app_handle(), &state);
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_app_overview,
            get_stealth_status,
            set_main_stealth,
            get_desktop_prefs,
            save_desktop_prefs,
            get_ai_settings,
            save_ai_settings,
            clear_ai_api_key,
            test_ai_connections,
            get_audio_devices,
            set_audio_selection,
            start_audio_meter,
            stop_audio_meter,
            start_realtime_interview,
            end_realtime_interview,
            get_realtime_snapshot,
            update_realtime_settings,
            trigger_realtime_answer,
            cancel_realtime_answer,
            set_overlay_passive,
            get_overlay_passive,
            quit_application,
            list_workspaces,
            create_workspace,
            get_workspace_detail,
            save_workspace_materials,
            delete_workspace,
            extract_local_file,
            workspace_chat_send,
            get_personal_library,
            save_personal_profile,
            set_active_profile,
            import_personal_files,
            import_personal_text,
            import_curated_package_file,
            save_personal_card,
            delete_personal_source,
            search_knowledge_playground,
            list_interviews,
            update_interview_record,
            export_interview_file,
            transfer_interview_to_feedback,
            study_coach_jd_readiness,
            study_coach_card_cues,
            study_coach_review_digest,
            get_budget_estimate,
            set_manual_budget_balance,
            save_budget_assumptions,
            save_billing_credentials,
            query_aliyun_balance,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Cheat Bluff");
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use crate::knowledge::import_curated_package;
    use tempfile::tempdir;

    #[test]
    fn curated_package_import_enforces_quote_provenance_and_indexes_for_retrieval() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let replica_dir = dir.path().join("replica-service");
        let cipher = LocalDataCipher::initialize(replica_dir.join("protected-data-key.json"), &crypt).unwrap();
        let mut store = ReplicaDataStore::initialize(replica_dir.clone(), cipher.clone()).unwrap();
        let mut index = KnowledgeIndex::initialize(replica_dir.join("knowledge-index.json"), cipher).unwrap();

        let profile_id = Uuid::new_v4().to_string();
        store.state.personal_library.profiles.push(PersonalProfile {
            id: profile_id.clone(),
            name: "测试档案".to_string(),
            ..Default::default()
        });

        let valid_pkg = serde_json::json!({
            "version": 1,
            "packageId": "demo-cache-pkg",
            "sources": [{
                "key": "docs/cache.md",
                "name": "cache.md",
                "content": "第一行介绍\n布隆过滤器通过多个哈希函数将元素映射到位数组，能在 O(k) 时间内拦截绝大多数不存在的 key。\n第三行收尾",
                "relationship": "reference"
            }],
            "cards": [{
                "id": "card-bloom-1",
                "title": "布隆过滤器防缓存穿透",
                "project": "bagu-redis",
                "question": "布隆过滤器是如何防止 Redis 缓存穿透的？",
                "answer": "通过多哈希位数组提前拦截不存在的 key。",
                "spokenAnswers": {
                    "quick": "布隆过滤器用位数组和多个哈希提前挡掉根本不存在的 key，不让无效请求打穿到数据库。",
                    "standard": "缓存穿透最怕恶意查库里不存在的 key，每次都绕过缓存直接打 DB。布隆过滤器会把所有合法 key 用多个哈希映射到 bit 数组里，请求进来先查位数组，只要有一位是 0 就肯定不存在，直接拦截返回。"
                },
                "aliases": ["缓存穿透怎么用布隆过滤器防"],
                "followUps": ["布隆过滤器为什么不支持直接删除？"],
                "evidence": [{
                    "sourceKey": "docs/cache.md",
                    "quote": "布隆过滤器通过多个哈希函数将元素映射到位数组，能在 O(k) 时间内拦截绝大多数不存在的 key。",
                    "startLine": 2,
                    "endLine": 2
                }]
            }]
        })
        .to_string();

        let (srcs, cards) = import_curated_package(&mut store, &mut index, &profile_id, &valid_pkg).unwrap();
        assert_eq!(srcs, 1);
        assert_eq!(cards, 1);

        // Verify fast card match returns quick spoken answer
        let matched = crate::knowledge::match_verified_card_fast(
            &store,
            Some(&profile_id),
            "布隆过滤器是怎么防缓存穿透的？",
            "quick",
        );
        assert!(matched.is_some());
        assert!(matched.unwrap().1.contains("位数组"));

        // Verify forged quote is rejected (only mutate quote, not source content) AND leaves store untouched
        let mut bad_val: Value = serde_json::from_str(&valid_pkg).unwrap();
        bad_val["cards"][0]["evidence"][0]["quote"] = Value::String("完全捏造的、原文根本不存在的虚假引用句子。".to_string());
        let src_count_before = store.state.personal_library.sources.len();
        assert!(import_curated_package(&mut store, &mut index, &profile_id, &bad_val.to_string()).is_err());
        assert_eq!(store.state.personal_library.sources.len(), src_count_before);
    }

    #[test]
    fn export_html_escapes_xss_payloads_safely() {
        let rec = InterviewRecord {
            id: "r1".to_string(),
            title: "<script>alert(1)</script>面试".to_string(),
            start_at: "2026-12-20T00:00:00Z".to_string(),
            transcripts: vec![crate::store::InterviewTranscriptItem {
                id: "t1".to_string(),
                source: "media".to_string(),
                content: "<img src=x onerror=alert(2)>".to_string(),
                is_final: true,
                created_at: "2026-12-20T00:01:00Z".to_string(),
                extra: Map::new(),
            }],
            ..Default::default()
        };
        let html = build_interview_export_html(&rec);
        assert!(!html.contains("<script>"));
        assert!(!html.contains("<img src=x"));
        assert!(html.contains("&lt;script&gt;"));
    }

    #[test]
    fn study_coach_jd_readiness_computes_coverage_and_drills() {
        let c1 = PersonalCard {
            id: "c1".to_string(),
            title: "Redis 分布式缓存".to_string(),
            question: "Redis 缓存雪崩怎么处理？".to_string(),
            summary: "通过随机过期时间与本地限流兜底防止 Redis 缓存雪崩。".to_string(),
            tags: vec!["Redis".to_string(), "高并发".to_string()],
            status: "ready".to_string(),
            ..Default::default()
        };
        let report = analyze_jd_readiness(&[&c1], "熟悉 Redis、Kafka、MySQL 与高并发系统设计");
        assert!(report.matched_terms.iter().any(|t| t.eq_ignore_ascii_case("Redis")));
        assert!(report.uncovered_terms.iter().any(|t| t.eq_ignore_ascii_case("Kafka")));
        assert!(!report.drills.is_empty());
    }

    #[test]
    fn desktop_prefs_and_budget_persist_and_estimate_hours() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let mut budget = InterviewBudgetStore::load(dir.path().join("interview-budget.json"), crypt);
        let est = budget.set_manual_balance(40.0).unwrap();
        assert_eq!(est.status, "ready");
        assert!((est.hours_low.unwrap() - 5.0).abs() < 1e-6); // 40 / 8.0 = 5h
        assert!((est.hours_high.unwrap() - (40.0 / 3.0)).abs() < 1e-6);
        assert_eq!(est.balance.as_ref().unwrap().source, "manual");

        let aliyun = budget.set_aliyun_balance(80.0).unwrap();
        assert_eq!(aliyun.balance.as_ref().unwrap().source, "aliyun");
    }

    #[test]
    fn hidpi_overlay_bounds_stay_strictly_inside_visible_work_area() {
        // 2560x1600 laptop at 150% DPI (work area height 1528 physical = 1706.7 x 1018.7 logical)
        let (x, y, w, h) = compute_overlay_logical_bounds(0, 0, 2560, 1528, 1.5);
        let logical_w = 2560.0 / 1.5;
        let logical_h = 1528.0 / 1.5;
        assert!(x >= 0.0 && x + w <= logical_w, "overlay off-screen X: x={} w={} lw={}", x, w, logical_w);
        assert!(y >= 0.0 && y + h <= logical_h, "overlay off-screen Y: y={} h={} lh={}", y, h, logical_h);

        // 3840x2160 4K at 200% DPI
        let (x2, y2, w2, h2) = compute_overlay_logical_bounds(0, 0, 3840, 2080, 2.0);
        assert!(x2 >= 0.0 && x2 + w2 <= 1920.0);
        assert!(y2 >= 0.0 && y2 + h2 <= 1040.0);
    }

    #[test]
    fn overlay_bounds_persist_restore_and_clamp_safely_across_hidpi_monitors() {
        let dir = tempdir().unwrap();
        let prefs_path = dir.path().join("cheater-desktop-v1.json");
        fs::write(
            &prefs_path,
            r#"{ "theme": "dark", "windowState": { "isMaximized": false } }"#,
        )
        .unwrap();

        let mut store = DesktopPrefsStore::load(prefs_path.clone());
        let saved = OverlayBounds {
            x: 240.0,
            y: 120.0,
            width: 560.0,
            height: 640.0,
            physical_x: Some(360),
            physical_y: Some(180),
            scale_factor: Some(1.5),
        };
        store.prefs.overlay_bounds = Some(saved);
        store.save().unwrap();

        // Reload and verify Electron keys preserved alongside persisted overlayBounds
        let reloaded = DesktopPrefsStore::load(prefs_path.clone());
        assert_eq!(reloaded.prefs.overlay_bounds, Some(saved));
        let raw_json: Value = serde_json::from_str(&fs::read_to_string(&prefs_path).unwrap()).unwrap();
        assert_eq!(raw_json["windowState"]["isMaximized"], false);
        assert_eq!(raw_json["overlayBounds"]["x"], 240.0);
        assert_eq!(raw_json["overlayBounds"]["physicalX"], 360);

        // Restoring on 150% HiDPI laptop (2560x1528 physical = 1706.7 x 1018.7 logical) preserves exact bounds
        let primary = (0, 0, 2560, 1528, 1.5);
        let restored = resolve_overlay_logical_bounds(reloaded.prefs.overlay_bounds, &[primary], primary);
        assert_eq!(restored, saved);

        // Mixed-DPI dual monitors: Primary 1920x1040 @ 1.0x + Right secondary 2560x1400 @ 1.5x at phys x=1920.
        // Note: phys x=2000 on secondary divides to logical 1333, which overlaps primary [0..1920]!
        // Using exact physical coordinates MUST keep it on the secondary monitor with 0px drift!
        let mon_primary = (0, 0, 1920, 1040, 1.0);
        let mon_right_hidpi = (1920, 0, 2560, 1400, 1.5);
        let mon_left_neg = (-1920, 0, 1920, 1040, 1.0);
        let monitors = [mon_primary, mon_right_hidpi, mon_left_neg];

        let on_right = OverlayBounds {
            x: 1333.0,
            y: 67.0,
            width: 520.0,
            height: 600.0,
            physical_x: Some(2000),
            physical_y: Some(100),
            scale_factor: Some(1.5),
        };
        let p_right = resolve_overlay_placement(Some(on_right), &monitors, mon_primary);
        assert_eq!(p_right.phys_x, 2000, "must stay on right HiDPI secondary monitor with 0px drift");
        assert_eq!(p_right.phys_y, 100);
        assert_eq!(p_right.phys_w, 780);
        assert_eq!(p_right.phys_h, 900);

        // Overlay on primary monitor at (1300, 100) @ 1.0x MUST stay on primary monitor!
        let on_primary = OverlayBounds {
            x: 1300.0,
            y: 100.0,
            width: 520.0,
            height: 600.0,
            physical_x: Some(1300),
            physical_y: Some(100),
            scale_factor: Some(1.0),
        };
        let p_primary = resolve_overlay_placement(Some(on_primary), &monitors, mon_primary);
        assert_eq!(p_primary.phys_x, 1300);
        assert_eq!(p_primary.phys_y, 100);
        assert_eq!(p_primary.phys_w, 520);

        // Overlay on negative-coordinate left monitor MUST restore exact negative physical origin
        let on_left = OverlayBounds {
            x: -1600.0,
            y: 120.0,
            width: 500.0,
            height: 580.0,
            physical_x: Some(-1600),
            physical_y: Some(120),
            scale_factor: Some(1.0),
        };
        let p_left = resolve_overlay_placement(Some(on_left), &monitors, mon_primary);
        assert_eq!(p_left.phys_x, -1600);
        assert_eq!(p_left.phys_y, 120);

        // Restoring saved bounds from an unplugged external monitor (x = 3200) clamps strictly inside primary monitor
        let offscreen = OverlayBounds {
            x: 3200.0,
            y: -400.0,
            width: 2400.0,
            height: 1500.0,
            physical_x: Some(4800),
            physical_y: Some(-600),
            scale_factor: Some(1.5),
        };
        let clamped_place = resolve_overlay_placement(Some(offscreen), &[primary], primary);
        assert!(clamped_place.phys_x >= 0 && clamped_place.phys_x + clamped_place.phys_w as i32 <= 2560);
        assert!(clamped_place.phys_y >= 0 && clamped_place.phys_y + clamped_place.phys_h as i32 <= 1528);
        assert!(clamped_place.logical.width >= 340.0 && clamped_place.logical.height >= 320.0);
    }

    #[test]
    fn desktop_prefs_audio_device_keys_roundtrip_electron_schema_losslessly() {
        let dir = tempdir().unwrap();
        let prefs_path = dir.path().join("cheater-desktop-v1.json");
        fs::write(
            &prefs_path,
            r#"{
              "theme": "dark",
              "locale": "zh-CN",
              "stealth": { "mainWindowHiddenFromCapture": true },
              "audioDevices": {
                "microphoneDeviceId": "mic-123",
                "systemAudioDeviceId": "spk-456"
              },
              "windowState": { "isMaximized": false }
            }"#,
        )
        .unwrap();

        let store = DesktopPrefsStore::load(prefs_path.clone());
        assert_eq!(store.prefs.audio_devices.input_device_id, "mic-123");
        assert_eq!(store.prefs.audio_devices.output_device_id, "spk-456");
        store.save().unwrap();

        let saved_json: Value = serde_json::from_str(&fs::read_to_string(&prefs_path).unwrap()).unwrap();
        assert_eq!(saved_json["audioDevices"]["microphoneDeviceId"], "mic-123");
        assert_eq!(saved_json["audioDevices"]["systemAudioDeviceId"], "spk-456");
        assert_eq!(saved_json["windowState"]["isMaximized"], false);
    }

    #[test]
    fn manual_personal_card_is_usable_and_curated_reimport_deduplicates() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let replica_dir = dir.path().join("replica-service");
        let cipher = LocalDataCipher::initialize(replica_dir.join("protected-data-key.json"), &crypt).unwrap();
        let mut store = ReplicaDataStore::initialize(replica_dir.clone(), cipher.clone()).unwrap();
        let mut index = KnowledgeIndex::initialize(replica_dir.join("knowledge-index.json"), cipher).unwrap();

        let pid = Uuid::new_v4().to_string();
        store.state.personal_library.profiles.push(PersonalProfile {
            id: pid.clone(),
            name: "测试档案".to_string(),
            ..Default::default()
        });
        let manual = PersonalCard {
            id: "manual-1".to_string(),
            profile_id: pid.clone(),
            source_id: String::new(),
            source_hash: String::new(),
            title: "MVCC ReadView 可见性".to_string(),
            question: "InnoDB 的 MVCC 是怎么配合 ReadView 工作的？".to_string(),
            summary: "每次快照读根据 ReadView 活跃事务列表沿 undo log 版本链找到可见版本。".to_string(),
            status: "ready".to_string(),
            origin: Some("manual".to_string()),
            ..Default::default()
        };
        store.state.personal_library.cards.push(manual);
        assert_eq!(store.usable_cards_for_profile(&pid).len(), 1);
        assert!(crate::knowledge::match_verified_card_fast(
            &store,
            Some(&pid),
            "InnoDB 的 MVCC 怎么配合 ReadView 工作？",
            "standard"
        )
        .is_some());

        // Re-importing same curated package twice must NOT duplicate cards
        let pkg = serde_json::json!({
            "version": 1,
            "packageId": "pkg-dedup",
            "sources": [{
                "key": "a.md",
                "name": "a.md",
                "content": "第一行\n一致性哈希把节点和请求映射到虚拟环上减少扩容迁移。\n第三行"
            }],
            "cards": [{
                "id": "c-hash",
                "title": "一致性哈希",
                "question": "一致性哈希为什么用虚拟节点？",
                "answer": "解决数据倾斜并在节点上下线时平滑迁移。",
                "evidence": [{
                    "sourceKey": "a.md",
                    "quote": "一致性哈希把节点和请求映射到虚拟环上减少扩容迁移。",
                    "startLine": 2,
                    "endLine": 2
                }]
            }]
        })
        .to_string();
        import_curated_package(&mut store, &mut index, &pid, &pkg).unwrap();
        import_curated_package(&mut store, &mut index, &pid, &pkg).unwrap();
        let matching_count = store
            .state
            .personal_library
            .cards
            .iter()
            .filter(|c| c.title == "一致性哈希")
            .count();
        assert_eq!(matching_count, 1, "re-importing curated package must deduplicate card IDs");
    }
}

