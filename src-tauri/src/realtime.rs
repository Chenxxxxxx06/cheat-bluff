//! Full-duplex realtime interview session engine:
//! Native WASAPI dual-channel capture -> 160ms PCM early endpointing & bleed suppression ->
//! DashScope streaming ASR -> Trajectory analysis -> Instant verified card radar hints ->
//! Follow-up hot cache slots (<5ms) & Speculative LLM streaming -> Background WinRT OCR pre-reader ->
//! Encrypted persistence into `ReplicaDataStore`.

use crate::ai_client::{AiClient, ChatMessage, CompletionRequest, VisionImage};
use crate::asr::{spawn_asr_channel, AsrEvent};
use crate::asr_lexicon::{extract_dynamic_terms, normalize_speech_text};
use crate::audio::{
    analyze_stereo_pcm_level, attenuate_left_channel, classify_speaker_activity,
    extract_mono_channel, now_epoch_ms, start_dual_capture, DualAudioCaptureHandle,
    StereoSpeakerTracker,
};
use crate::crypto::write_file_atomic;
use crate::followup_cache::{compact_micro_hint, FollowUpHotCache, HotFollowUpSlot};
use crate::knowledge::{match_verified_card_fast, normalize_unit_vec, tokenize_query, KnowledgeIndex};
use crate::prompts::{
    build_realtime_system_prompt, classify_question_type, normalize_answer_length,
    resolve_max_tokens, RealtimePromptOptions,
};
use crate::screen_prereader::{is_screen_coding_trigger, PreReadCodingProblem, ScreenPreReaderState};
use crate::settings::{AiSettingsStore, DesktopPrefsStore};
use crate::store::{
    iso_now, InterviewAnswerMessage, InterviewTranscriptItem, ReplicaDataStore,
};
use crate::trajectory::{analyze_trajectory, trajectory_overlap};
use crate::win32_stealth::{capture_screen_bgra, encode_frame_for_vision};
use crate::win_ocr;
use anyhow::{anyhow, Result};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, Notify};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub active: bool,
    pub interview_id: Option<String>,
    pub workspace_id: Option<String>,
    pub title: String,
    pub automation_mode: String, // "auto" | "manual"
    pub answer_length: String,   // "quick" | "standard" | "deep"
    pub asr_state: String,
    pub asr_model: String,
    pub screen_preread_enabled: bool,
    pub preread_problem: Option<PreReadCodingProblem>,
    pub started_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerAnswerInput {
    pub text: Option<String>,
    pub use_latest_transcript: Option<bool>,
    pub include_screenshot: Option<bool>,
    pub answer_length: Option<String>,
    pub parent_message_id: Option<String>,
    pub is_deep_dive: Option<bool>,
}

struct ActiveAnswerTask {
    request_id: String,
    cancel: CancellationToken,
}

struct SpeculativeState {
    text: String,
    finished: bool,
    failed: bool,
}

struct SpeculativeDraft {
    core_terms: HashSet<String>,
    answer_length: String,
    cancel: CancellationToken,
    state: Arc<Mutex<SpeculativeState>>,
    notify: Arc<Notify>,
}

pub struct RealtimeSessionInner {
    pub interview_id: String,
    pub workspace_id: Option<String>,
    pub personal_profile_id: Option<String>,
    pub title: String,
    pub language: String,
    pub started_at: String,
    pub started_instant: Instant,
    pub automation_mode: String,
    pub answer_length: String,
    pub asr_state: String,
    pub asr_model: String,
    pub screen_preread_enabled: bool,
    pub dynamic_terms: Vec<String>,
    pub latest_interviewer_text: String,
    pub latest_interviewer_final: bool,
    pub pending_interviewer_prefix: Option<(String, Instant)>,
    pub last_answered_question: String,
    pub last_auto_trigger_at: Option<Instant>,
    pub last_assistant_message_id: Option<String>,
    pub recent_turns: VecDeque<(String, String)>, // (question, answer)
    pub hot_cache: FollowUpHotCache,
    pub prereader: ScreenPreReaderState,
    active_answer: Option<ActiveAnswerTask>,
    speculative: Option<SpeculativeDraft>,
    warmup_cancel: Option<CancellationToken>,
    store_dirty: Arc<AtomicBool>,
    session_cancel: CancellationToken,
    _audio_handle: Option<DualAudioCaptureHandle>,
}

pub struct RealtimeManager {
    active: Arc<Mutex<Option<RealtimeSessionInner>>>,
    app: AppHandle,
    store: Arc<RwLock<ReplicaDataStore>>,
    knowledge: Arc<RwLock<KnowledgeIndex>>,
    ai_settings: Arc<RwLock<AiSettingsStore>>,
    desktop_prefs: Arc<RwLock<DesktopPrefsStore>>,
    ai_client: AiClient,
    own_hwnds: Arc<Mutex<Vec<isize>>>,
}

impl RealtimeManager {
    pub fn new(
        app: AppHandle,
        store: Arc<RwLock<ReplicaDataStore>>,
        knowledge: Arc<RwLock<KnowledgeIndex>>,
        ai_settings: Arc<RwLock<AiSettingsStore>>,
        desktop_prefs: Arc<RwLock<DesktopPrefsStore>>,
        ai_client: AiClient,
        own_hwnds: Arc<Mutex<Vec<isize>>>,
    ) -> Self {
        Self {
            active: Arc::new(Mutex::new(None)),
            app,
            store,
            knowledge,
            ai_settings,
            desktop_prefs,
            ai_client,
            own_hwnds,
        }
    }

    pub fn snapshot(&self) -> SessionSnapshot {
        let guard = self.active.lock();
        if let Some(s) = guard.as_ref() {
            let now_ms = now_epoch_ms();
            SessionSnapshot {
                active: true,
                interview_id: Some(s.interview_id.clone()),
                workspace_id: s.workspace_id.clone(),
                title: s.title.clone(),
                automation_mode: s.automation_mode.clone(),
                answer_length: s.answer_length.clone(),
                asr_state: s.asr_state.clone(),
                asr_model: s.asr_model.clone(),
                screen_preread_enabled: s.screen_preread_enabled,
                preread_problem: s.prereader.fresh_problem(now_ms).cloned(),
                started_at: Some(s.started_at.clone()),
            }
        } else {
            let default_len = self.desktop_prefs.read().prefs.default_answer_length.clone();
            SessionSnapshot {
                active: false,
                interview_id: None,
                workspace_id: None,
                title: String::new(),
                automation_mode: "auto".to_string(),
                answer_length: default_len,
                asr_state: "idle".to_string(),
                asr_model: String::new(),
                screen_preread_enabled: true,
                preread_problem: None,
                started_at: None,
            }
        }
    }

    pub fn start_session(
        self: &Arc<Self>,
        workspace_id: Option<String>,
        title: Option<String>,
        language: Option<String>,
    ) -> Result<SessionSnapshot> {
        // End any previous session first
        let _ = self.end_session();

        let interview = {
            let mut st = self.store.write();
            st.create_interview(workspace_id.clone(), title, language)?
        };

        // Extract dynamic user terms from loaded personal cards + resume/JD for ASR lexicon
        let dynamic_terms = {
            let st = self.store.read();
            let (resume, jd) = st.workspace_resume_and_jd(workspace_id.as_deref());
            let pid = interview.personal_profile_id.as_deref();
            let card_terms: Vec<String> = pid
                .map(|p| {
                    st.usable_cards_for_profile(p)
                        .into_iter()
                        .flat_map(|c| {
                            let mut v = c.tags.clone();
                            if let Some(proj) = &c.project {
                                v.push(proj.clone());
                            }
                            v
                        })
                        .collect()
                })
                .unwrap_or_default();
            extract_dynamic_terms(
                card_terms.iter().map(|s| s.as_str()),
                &format!("{} {}", resume, jd),
            )
        };

        let creds_opt = self.ai_settings.read().resolve_credentials().ok();
        let prefs = self.desktop_prefs.read().prefs.clone();
        let interviewer_only = self.ai_settings.read().state.interviewer_only_audio;
        let session_cancel = CancellationToken::new();

        // Start native Rust WASAPI dual-channel audio capture
        let (pcm_tx, mut pcm_rx) = mpsc::channel::<Vec<u8>>(64);
        let audio_handle = start_dual_capture(
            prefs.audio_devices.input_device_id.clone(),
            prefs.audio_devices.output_device_id.clone(),
            !interviewer_only,
            pcm_tx,
        );

        let (asr_ev_tx, mut asr_ev_rx) = mpsc::channel::<AsrEvent>(128);
        let mut right_asr_tx: Option<mpsc::Sender<Vec<u8>>> = None;
        let mut left_asr_tx: Option<mpsc::Sender<Vec<u8>>> = None;
        let mut initial_asr_state = "manual_only".to_string();
        let mut initial_asr_model = String::new();

        if let Some(creds) = creds_opt {
            if !creds.asr_url.contains(".invalid") {
                initial_asr_state = "connecting".to_string();
                initial_asr_model = creds.asr_model.clone();
                let (r_tx, r_rx) = mpsc::channel::<Vec<u8>>(64);
                spawn_asr_channel(
                    "right".to_string(),
                    creds.clone(),
                    r_rx,
                    asr_ev_tx.clone(),
                    session_cancel.clone(),
                );
                right_asr_tx = Some(r_tx);

                if !interviewer_only {
                    let (l_tx, l_rx) = mpsc::channel::<Vec<u8>>(64);
                    spawn_asr_channel(
                        "left".to_string(),
                        creds,
                        l_rx,
                        asr_ev_tx.clone(),
                        session_cancel.clone(),
                    );
                    left_asr_tx = Some(l_tx);
                }
            }
        }

        let store_dirty = Arc::new(AtomicBool::new(false));
        let inner = RealtimeSessionInner {
            interview_id: interview.id.clone(),
            workspace_id: interview.workspace_id.clone(),
            personal_profile_id: interview.personal_profile_id.clone(),
            title: interview.title.clone(),
            language: interview.language.clone(),
            started_at: interview.start_at.clone(),
            started_instant: Instant::now(),
            automation_mode: "auto".to_string(),
            answer_length: normalize_answer_length(Some(&prefs.default_answer_length)).to_string(),
            asr_state: initial_asr_state,
            asr_model: initial_asr_model,
            screen_preread_enabled: true,
            dynamic_terms,
            latest_interviewer_text: String::new(),
            latest_interviewer_final: false,
            pending_interviewer_prefix: None,
            last_answered_question: String::new(),
            last_auto_trigger_at: None,
            last_assistant_message_id: None,
            recent_turns: VecDeque::with_capacity(6),
            hot_cache: FollowUpHotCache::default(),
            prereader: ScreenPreReaderState::default(),
            active_answer: None,
            speculative: None,
            warmup_cancel: None,
            store_dirty: store_dirty.clone(),
            session_cancel: session_cancel.clone(),
            _audio_handle: Some(audio_handle),
        };
        *self.active.lock() = Some(inner);

        // Task 0: Debounced background encrypted persistence (keeps ASR hot path <0.2ms!)
        let store_for_flush = self.store.clone();
        let cancel_flush = session_cancel.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(4));
            loop {
                tokio::select! {
                    _ = cancel_flush.cancelled() => break,
                    _ = interval.tick() => {}
                }
                if !store_dirty.swap(false, Ordering::AcqRel) {
                    continue;
                }
                let snap_res = store_for_flush.read().snapshot_serialized();
                if let Ok((path, cipher, serialized)) = snap_res {
                    let _ = tokio::task::spawn_blocking(move || {
                        if let Ok(enc) = cipher.encrypt_text(&serialized) {
                            let _ = write_file_atomic(&path, &enc);
                        }
                    })
                    .await;
                }
            }
        });

        // Task 1: Stereo PCM audio processor -> RMS meters + acoustic bleed suppression + 160ms PCM early endpointing -> ASR feed
        let mgr_audio = Arc::clone(self);
        let cancel_audio = session_cancel.clone();
        tokio::spawn(async move {
            let mut tracker = StereoSpeakerTracker::default();
            let mut meter_tick = 0u32;
            while !cancel_audio.is_cancelled() {
                let maybe_pcm = tokio::select! {
                    _ = cancel_audio.cancelled() => break,
                    p = pcm_rx.recv() => p,
                };
                let Some(mut stereo) = maybe_pcm else {
                    break;
                };
                let now_ms = now_epoch_ms();
                if let Some(level) = analyze_stereo_pcm_level(&stereo, now_ms) {
                    let act = classify_speaker_activity(&level, &mut tracker, now_ms);
                    if act.bleed_suppressed {
                        attenuate_left_channel(&mut stereo, 0.08);
                    }
                    meter_tick = meter_tick.wrapping_add(1);
                    if meter_tick % 2 == 0 {
                        let _ = mgr_audio.app.emit("audio:levels", &level);
                    }
                    if act.early_endpoint_fired {
                        mgr_audio.on_pcm_early_endpoint();
                    }
                }
                if let Some(tx) = &right_asr_tx {
                    let mono_r = extract_mono_channel(&stereo, "right");
                    let _ = tx.try_send(mono_r);
                }
                if let Some(tx) = &left_asr_tx {
                    let mono_l = extract_mono_channel(&stereo, "left");
                    let _ = tx.try_send(mono_l);
                }
            }
        });

        // Task 2: ASR event router
        let mgr_asr = Arc::clone(self);
        let cancel_asr = session_cancel.clone();
        tokio::spawn(async move {
            while !cancel_asr.is_cancelled() {
                let maybe_ev = tokio::select! {
                    _ = cancel_asr.cancelled() => break,
                    e = asr_ev_rx.recv() => e,
                };
                let Some(ev) = maybe_ev else {
                    break;
                };
                mgr_asr.handle_asr_event(ev);
            }
        });

        // Task 3: Silent background screen-diff OCR pre-reader (every 2 seconds)
        let mgr_screen = Arc::clone(self);
        let cancel_screen = session_cancel;
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(2));
            loop {
                tokio::select! {
                    _ = cancel_screen.cancelled() => break,
                    _ = interval.tick() => {}
                }
                let enabled = mgr_screen
                    .active
                    .lock()
                    .as_ref()
                    .map(|s| s.screen_preread_enabled)
                    .unwrap_or(false);
                if !enabled {
                    continue;
                }
                let ignore = mgr_screen.own_hwnds.lock().clone();
                let frame = match tokio::task::spawn_blocking(move || capture_screen_bgra(&ignore)).await {
                    Ok(Ok(f)) => f,
                    _ => continue,
                };
                let run_ocr = {
                    let mut guard = mgr_screen.active.lock();
                    guard
                        .as_mut()
                        .map(|s| s.prereader.should_run_ocr(&frame))
                        .unwrap_or(false)
                };
                if !run_ocr {
                    continue;
                }
                let ocr_text = match tokio::task::spawn_blocking(move || {
                    win_ocr::recognize_bgra(&frame.bgra, frame.width, frame.height)
                })
                .await
                {
                    Ok(Ok(t)) => t,
                    _ => continue,
                };
                let detected = {
                    let mut guard = mgr_screen.active.lock();
                    guard
                        .as_mut()
                        .and_then(|s| s.prereader.update_from_ocr(&ocr_text))
                };
                if let Some(problem) = detected {
                    let _ = mgr_screen.app.emit(
                        "interview:event",
                        serde_json::json!({
                            "type": "screen_preread",
                            "problem": problem,
                        }),
                    );
                }
            }
        });

        let snap = self.snapshot();
        let _ = self.app.emit(
            "interview:event",
            serde_json::json!({ "type": "snapshot", "snapshot": &snap }),
        );
        Ok(snap)
    }

    pub fn end_session(&self) -> Result<SessionSnapshot> {
        let ended = self.active.lock().take();
        if let Some(mut s) = ended {
            s.session_cancel.cancel();
            if let Some(ans) = s.active_answer.take() {
                ans.cancel.cancel();
            }
            if let Some(spec) = s.speculative.take() {
                spec.cancel.cancel();
            }
            if let Some(wc) = s.warmup_cancel.take() {
                wc.cancel();
            }
            let elapsed_secs = s.started_instant.elapsed().as_secs();
            let end_ts = iso_now();
            {
                let mut st = self.store.write();
                if let Some(iv) = st
                    .state
                    .interviews
                    .iter_mut()
                    .find(|i| i.id == s.interview_id)
                {
                    iv.status = "ended".to_string();
                    iv.end_at = Some(end_ts.clone());
                    iv.updated_at = end_ts;
                    iv.duration_seconds = Some(elapsed_secs);
                }
                let _ = st.save();
            }
        }
        let snap = self.snapshot();
        let _ = self.app.emit(
            "interview:event",
            serde_json::json!({ "type": "snapshot", "snapshot": &snap }),
        );
        Ok(snap)
    }

    pub fn update_settings(
        &self,
        automation_mode: Option<String>,
        answer_length: Option<String>,
        screen_preread_enabled: Option<bool>,
    ) -> SessionSnapshot {
        {
            let mut guard = self.active.lock();
            if let Some(s) = guard.as_mut() {
                if let Some(m) = automation_mode {
                    if m == "auto" || m == "manual" {
                        s.automation_mode = m;
                    }
                }
                if let Some(l) = answer_length {
                    s.answer_length = normalize_answer_length(Some(&l)).to_string();
                }
                if let Some(sp) = screen_preread_enabled {
                    s.screen_preread_enabled = sp;
                }
            }
        }
        let snap = self.snapshot();
        let _ = self.app.emit(
            "interview:event",
            serde_json::json!({ "type": "snapshot", "snapshot": &snap }),
        );
        snap
    }

    pub fn cancel_active_answer(&self) {
        let mut guard = self.active.lock();
        if let Some(s) = guard.as_mut() {
            if let Some(active) = s.active_answer.take() {
                active.cancel.cancel();
                let _ = self.app.emit(
                    "interview:event",
                    serde_json::json!({
                        "type": "answer_finish",
                        "requestId": active.request_id,
                        "status": "cancelled",
                    }),
                );
            }
        }
    }

    fn handle_asr_event(self: &Arc<Self>, ev: AsrEvent) {
        match ev {
            AsrEvent::Status {
                channel,
                state,
                model,
                message,
            } => {
                if channel == "right" {
                    let mut guard = self.active.lock();
                    if let Some(s) = guard.as_mut() {
                        s.asr_state = state.clone();
                        s.asr_model = model.clone();
                    }
                }
                let _ = self.app.emit(
                    "interview:event",
                    serde_json::json!({
                        "type": "asr_status",
                        "channel": channel,
                        "state": state,
                        "model": model,
                        "message": message,
                    }),
                );
            }
            AsrEvent::Transcript {
                channel,
                text,
                is_final,
                item_id,
            } => {
                let (normalized, combined_question, interview_id, auto_mode, answer_length, profile_id, store_dirty) = {
                    let mut guard = self.active.lock();
                    let Some(s) = guard.as_mut() else {
                        return;
                    };
                    let norm = normalize_speech_text(&text, &s.dynamic_terms);
                    if norm.is_empty() {
                        return;
                    }
                    let mut combined = norm.clone();
                    if channel == "right" {
                        // Combine recent dangling setup clause (<=14s old) so 2-sentence interviewer
                        // questions keep full topic context (e.g. "我看你用了 Redis" + "穿透怎么防？")
                        if let Some((ref prefix, ts)) = s.pending_interviewer_prefix {
                            if ts.elapsed() <= Duration::from_secs(14) && !norm.starts_with(prefix) {
                                combined = format!("{} {}", prefix, norm);
                            } else if ts.elapsed() > Duration::from_secs(14) {
                                s.pending_interviewer_prefix = None;
                            }
                        }
                        s.latest_interviewer_text = combined.clone();
                        s.latest_interviewer_final = is_final;
                    }
                    (
                        norm,
                        combined,
                        s.interview_id.clone(),
                        s.automation_mode.clone(),
                        s.answer_length.clone(),
                        s.personal_profile_id.clone(),
                        s.store_dirty.clone(),
                    )
                };

                let _ = self.app.emit(
                    "interview:event",
                    serde_json::json!({
                        "type": "asr_transcript",
                        "channel": channel,
                        "text": normalized,
                        "isFinal": is_final,
                        "itemId": item_id,
                    }),
                );

                // Append finalized transcript turns in memory and mark dirty for debounced async save
                if is_final {
                    let mut st = self.store.write();
                    if let Some(iv) = st.state.interviews.iter_mut().find(|i| i.id == interview_id) {
                        iv.transcripts.push(InterviewTranscriptItem {
                            id: item_id.clone(),
                            source: if channel == "left" {
                                "mic".to_string()
                            } else {
                                "media".to_string()
                            },
                            content: normalized.clone(),
                            is_final: true,
                            created_at: iso_now(),
                            extra: Default::default(),
                        });
                        iv.updated_at = iso_now();
                    }
                    store_dirty.store(true, Ordering::Release);
                }

                // Only interviewer channel ("right") triggers radar hints, speculative pre-warming, & auto-answering
                if channel != "right" {
                    return;
                }

                let traj = analyze_trajectory(&combined_question);
                if traj.is_backchannel {
                    return;
                }

                // Retain dangling setup clauses briefly so the following sentence inherits the topic
                if is_final {
                    let mut guard = self.active.lock();
                    if let Some(s) = guard.as_mut() {
                        if traj.is_dangling || !traj.has_question_cue {
                            s.pending_interviewer_prefix =
                                Some((combined_question.chars().take(120).collect(), Instant::now()));
                        } else {
                            s.pending_interviewer_prefix = None;
                        }
                    }
                }

                // Instant local radar hint (<5ms) while interviewer is speaking!
                if combined_question.chars().count() >= 5 {
                    let hint = {
                        let st = self.store.read();
                        if let Some((card, spoken, _)) = match_verified_card_fast(
                            &st,
                            profile_id.as_deref(),
                            &combined_question,
                            "quick",
                        ) {
                            Some((
                                "verified_card",
                                card.title.clone(),
                                spoken.chars().take(120).collect::<String>(),
                            ))
                        } else {
                            let idx = self.knowledge.read();
                            let hits = idx.search_fast(&combined_question, None, 2);
                            hits.first().map(|h| {
                                (
                                    "fast_hint",
                                    h.title.clone(),
                                    h.content.chars().take(110).collect::<String>(),
                                )
                            })
                        }
                    };
                    if let Some((kind, title, snippet)) = hint {
                        let _ = self.app.emit(
                            "interview:event",
                            serde_json::json!({
                                "type": "answer_hint",
                                "kind": kind,
                                "title": title,
                                "text": snippet,
                                "stage": if is_final { "ready" } else { "radar" },
                                "questionType": traj.question_type,
                            }),
                        );
                    }
                }

                // Full-duplex speculative draft pre-warming while interviewer is finishing sentence
                if !is_final && auto_mode == "auto" && traj.ready_for_speculative_draft {
                    self.maybe_start_speculative_draft(&combined_question, &traj.core_terms, &answer_length);
                }

                // On final sentence in auto mode, trigger answer immediately (respecting cooldown & dedup)
                if is_final && auto_mode == "auto" && !traj.is_dangling && traj.has_question_cue {
                    self.maybe_auto_trigger(&combined_question);
                }
            }
        }
    }

    /// 160ms local PCM early endpointing: interviewer paused for >=160ms after speaking!
    fn on_pcm_early_endpoint(self: &Arc<Self>) {
        let candidate_q = {
            let guard = self.active.lock();
            let Some(s) = guard.as_ref() else {
                return;
            };
            if s.automation_mode != "auto" || s.latest_interviewer_text.trim().is_empty() {
                return;
            }
            if s.latest_interviewer_text == s.last_answered_question {
                return;
            }
            s.latest_interviewer_text.clone()
        };
        let traj = analyze_trajectory(&candidate_q);
        if traj.ready_for_speculative_draft {
            self.maybe_auto_trigger(&candidate_q);
        }
    }

    fn maybe_auto_trigger(self: &Arc<Self>, question: &str) {
        let cooldown_ms = self.ai_settings.read().state.auto_answer_cooldown_ms as u64;
        let should_fire = {
            let mut guard = self.active.lock();
            let Some(s) = guard.as_mut() else {
                return;
            };
            if s.last_answered_question == question {
                return;
            }
            if let Some(prev) = s.last_auto_trigger_at {
                if prev.elapsed() < Duration::from_millis(cooldown_ms.max(120)) {
                    return;
                }
            }
            s.last_answered_question = question.to_string();
            s.last_auto_trigger_at = Some(Instant::now());
            true
        };
        if should_fire {
            let mgr = Arc::clone(self);
            let q = question.to_string();
            tokio::spawn(async move {
                let _ = mgr
                    .trigger_answer(TriggerAnswerInput {
                        text: Some(q),
                        use_latest_transcript: Some(false),
                        include_screenshot: Some(false),
                        answer_length: None,
                        parent_message_id: None,
                        is_deep_dive: None,
                    })
                    .await;
            });
        }
    }

    fn maybe_start_speculative_draft(
        self: &Arc<Self>,
        question: &str,
        core_terms: &HashSet<String>,
        answer_length: &str,
    ) {
        let Ok(creds) = self.ai_settings.read().resolve_credentials() else {
            return;
        };
        if creds.base_url.contains(".invalid") {
            return;
        }
        let (draft_cancel, draft_state, draft_notify, lang, profile_ctx, hits_text) = {
            let mut guard = self.active.lock();
            let Some(s) = guard.as_mut() else {
                return;
            };
            if let Some(existing) = &s.speculative {
                if trajectory_overlap(&existing.core_terms, core_terms) >= 0.65 {
                    return; // Existing speculative draft is still on-topic!
                }
                existing.cancel.cancel();
            }
            let cancel = s.session_cancel.child_token();
            let state = Arc::new(Mutex::new(SpeculativeState {
                text: String::new(),
                finished: false,
                failed: false,
            }));
            let notify = Arc::new(Notify::new());
            s.speculative = Some(SpeculativeDraft {
                core_terms: core_terms.clone(),
                answer_length: answer_length.to_string(),
                cancel: cancel.clone(),
                state: state.clone(),
                notify: notify.clone(),
            });
            let p_ctx = self
                .store
                .read()
                .format_profile_context(s.personal_profile_id.as_deref());
            let hits = self.knowledge.read().search_fast(question, None, 4);
            let h_txt = hits
                .iter()
                .map(|h| format!("[{}] {}", h.title, h.content.chars().take(420).collect::<String>()))
                .collect::<Vec<_>>()
                .join("\n\n");
            (cancel, state, notify, s.language.clone(), p_ctx, h_txt)
        };

        let ai = self.ai_client.clone();
        let q = question.to_string();
        let alen = answer_length.to_string();
        tokio::spawn(async move {
            let qtype = classify_question_type(&q);
            let sys = build_realtime_system_prompt(&RealtimePromptOptions {
                language: &lang,
                question: &q,
                question_type: qtype,
                answer_length: &alen,
                general_knowledge: hits_text.is_empty(),
                is_deep_dive_continuation: false,
                verified_card_text: None,
                fast_opening: None,
            });
            let user_msg = if hits_text.is_empty() && profile_ctx.is_empty() {
                q.clone()
            } else {
                format!(
                    "参考背景与检索证据：\n{}\n{}\n\n面试官问题：{}",
                    profile_ctx, hits_text, q
                )
            };
            let max_tok = resolve_max_tokens(creds.max_answer_tokens, &alen, qtype, false);
            let res = ai
                .complete_stream(
                    &creds,
                    CompletionRequest {
                        messages: vec![
                            ChatMessage {
                                role: "system".to_string(),
                                content: sys,
                            },
                            ChatMessage {
                                role: "user".to_string(),
                                content: user_msg,
                            },
                        ],
                        image: None,
                        use_fast_model: true,
                        max_tokens: Some(max_tok),
                        temperature: 0.25,
                    },
                    draft_cancel,
                    |delta| {
                        draft_state.lock().text.push_str(delta);
                        draft_notify.notify_waiters();
                    },
                )
                .await;
            {
                let mut st = draft_state.lock();
                if res.is_ok() {
                    st.finished = true;
                } else {
                    st.failed = true;
                }
            }
            draft_notify.notify_waiters();
        });
    }

    /// Primary answer trigger (auto endpoint, manual text, screenshot solve, follow-up chip, or one-click deep dive).
    pub async fn trigger_answer(self: &Arc<Self>, input: TriggerAnswerInput) -> Result<String> {
        let started = Instant::now();
        let request_id = Uuid::new_v4().to_string();
        let user_msg_id = Uuid::new_v4().to_string();
        let assistant_msg_id = Uuid::new_v4().to_string();
        let cancel = CancellationToken::new();

        // Gather session state and supersede any in-flight answer
        let (
            interview_id,
            workspace_id,
            profile_id,
            language,
            answer_length,
            resolved_question,
            parent_msg_id,
            is_deep_dive,
            recent_turns,
            hot_hit,
            spec_hit,
            preread_problem,
        ) = {
            let mut guard = self.active.lock();
            let s = guard
                .as_mut()
                .ok_or_else(|| anyhow!("当前没有进行中的实时面试会话。"))?;

            if let Some(prev) = s.active_answer.take() {
                prev.cancel.cancel();
                let _ = self.app.emit(
                    "interview:event",
                    serde_json::json!({
                        "type": "answer_finish",
                        "requestId": prev.request_id,
                        "status": "cancelled",
                    }),
                );
            }
            s.active_answer = Some(ActiveAnswerTask {
                request_id: request_id.clone(),
                cancel: cancel.clone(),
            });

            let is_dd = input.is_deep_dive.unwrap_or(false);
            let len = normalize_answer_length(
                input
                    .answer_length
                    .as_deref()
                    .or(if is_dd { Some("deep") } else { Some(&s.answer_length) }),
            )
            .to_string();

            let raw_q = input
                .text
                .as_deref()
                .map(|t| t.trim())
                .filter(|t| !t.is_empty())
                .map(|t| t.to_string())
                .or_else(|| {
                    if input.use_latest_transcript.unwrap_or(true)
                        && !s.latest_interviewer_text.trim().is_empty()
                    {
                        Some(s.latest_interviewer_text.clone())
                    } else if input.include_screenshot.unwrap_or(false) {
                        Some("请直接解答我当前屏幕上的题目或技术问题。".to_string())
                    } else {
                        None
                    }
                })
                .ok_or_else(|| anyhow!("还没有识别到面试官提问，也可以直接在下方输入问题。"))?;

            let q = if is_dd && !raw_q.contains("深挖") {
                format!("继续深挖上一轮问题（底层机制、边界坑点与工程取舍）：{}", raw_q)
            } else {
                raw_q
            };
            s.last_answered_question = q.clone();

            let parent_id = input
                .parent_message_id
                .clone()
                .or_else(|| s.last_assistant_message_id.clone());

            // Check Follow-Up Hot Cache (<5ms!) when not requesting screenshot, deep dive, or deep length
            let hot = if !input.include_screenshot.unwrap_or(false) && !is_dd && len != "deep" {
                s.hot_cache.match_slot(&q, parent_id.as_deref(), &len)
            } else {
                None
            };

            // Check if a speculative draft already matches this question (finished OR live-streaming!)
            let q_terms = analyze_trajectory(&q).core_terms;
            let spec = if hot.is_none() && !input.include_screenshot.unwrap_or(false) && !is_dd {
                if let Some(draft) = s.speculative.take() {
                    if draft.answer_length == len
                        && trajectory_overlap(&draft.core_terms, &q_terms) >= 0.62
                    {
                        let failed = draft.state.lock().failed;
                        if !failed {
                            Some(draft)
                        } else {
                            draft.cancel.cancel();
                            None
                        }
                    } else {
                        draft.cancel.cancel();
                        None
                    }
                } else {
                    None
                }
            } else {
                if let Some(d) = s.speculative.take() {
                    d.cancel.cancel();
                }
                None
            };
            s.pending_interviewer_prefix = None;

            let traj = analyze_trajectory(&q);
            let preread = if is_screen_coding_trigger(&q, traj.is_visual_deictic) {
                s.prereader.fresh_problem(now_epoch_ms()).cloned()
            } else {
                None
            };

            (
                s.interview_id.clone(),
                s.workspace_id.clone(),
                s.personal_profile_id.clone(),
                s.language.clone(),
                len,
                q,
                parent_id,
                is_dd || traj.is_deep_dive,
                s.recent_turns.iter().cloned().collect::<Vec<_>>(),
                hot,
                spec,
                preread,
            )
        };

        let include_screenshot = input.include_screenshot.unwrap_or(false);

        // Emit answer_turn + answer_text_start immediately
        let _ = self.app.emit(
            "interview:event",
            serde_json::json!({
                "type": "answer_turn",
                "requestId": request_id,
                "userMessageId": user_msg_id,
                "assistantMessageId": assistant_msg_id,
                "parentMessageId": parent_msg_id,
                "resolvedText": resolved_question,
                "answerLength": answer_length,
                "includeScreenshot": include_screenshot,
            }),
        );
        let _ = self.app.emit(
            "interview:event",
            serde_json::json!({
                "type": "answer_text_start",
                "requestId": request_id,
                "messageId": assistant_msg_id,
            }),
        );

        // Path 1: Instant Follow-Up Hot Slot (<5ms!)
        if let Some((_matched_q, hot_answer)) = hot_hit {
            return self.finish_and_persist_answer(
                &interview_id,
                &request_id,
                &user_msg_id,
                &assistant_msg_id,
                parent_msg_id.as_deref(),
                &resolved_question,
                &hot_answer,
                "followup_hot_slot",
                &answer_length,
                include_screenshot,
                Vec::new(),
                Vec::new(),
                started.elapsed().as_millis() as u64,
                true,
            );
        }

        // Path 2: Instant Verified Personal / Curated Card Direct Hit (<10ms!)
        if !include_screenshot && !is_deep_dive && preread_problem.is_none() {
            let direct_card = {
                let st = self.store.read();
                match_verified_card_fast(&st, profile_id.as_deref(), &resolved_question, &answer_length)
                    .filter(|(_, _, score)| *score >= 0.72)
                    .map(|(card, text, _)| {
                        (
                            card.id.clone(),
                            text,
                            card.follow_ups.clone(),
                        )
                    })
            };
            if let Some((card_id, card_answer, follow_ups)) = direct_card {
                return self.finish_and_persist_answer(
                    &interview_id,
                    &request_id,
                    &user_msg_id,
                    &assistant_msg_id,
                    parent_msg_id.as_deref(),
                    &resolved_question,
                    &card_answer,
                    "verified_personal_knowledge_card",
                    &answer_length,
                    false,
                    vec![format!("personal-{}", card_id)],
                    follow_ups,
                    started.elapsed().as_millis() as u64,
                    true,
                );
            }
        }

        // Path 3: Speculative Draft Promotion (both completed AND live mid-stream continuation for 0ms TTFT!)
        if let Some(draft) = spec_hit {
            let mut emitted_bytes = 0usize;
            let mut spec_succeeded = false;
            loop {
                let notified = draft.notify.notified();
                let (delta, finished, failed) = {
                    let st = draft.state.lock();
                    let d = if st.text.len() > emitted_bytes {
                        let s = st.text[emitted_bytes..].to_string();
                        emitted_bytes = st.text.len();
                        s
                    } else {
                        String::new()
                    };
                    (d, st.finished, st.failed)
                };
                if !delta.is_empty() {
                    let _ = self.app.emit(
                        "interview:event",
                        serde_json::json!({
                            "type": "answer_text_delta",
                            "requestId": request_id,
                            "messageId": assistant_msg_id,
                            "delta": delta,
                        }),
                    );
                }
                if finished {
                    spec_succeeded = emitted_bytes > 0;
                    break;
                }
                if failed {
                    break;
                }
                tokio::select! {
                    _ = cancel.cancelled() => {
                        draft.cancel.cancel();
                        let _ = self.app.emit(
                            "interview:event",
                            serde_json::json!({
                                "type": "answer_finish",
                                "requestId": request_id,
                                "status": "cancelled",
                            }),
                        );
                        return Err(anyhow!("cancelled"));
                    }
                    _ = notified => {}
                }
            }
            if spec_succeeded {
                let full_draft = draft.state.lock().text.clone();
                return self.finish_and_persist_answer(
                    &interview_id,
                    &request_id,
                    &user_msg_id,
                    &assistant_msg_id,
                    parent_msg_id.as_deref(),
                    &resolved_question,
                    &full_draft,
                    "speculative_model",
                    &answer_length,
                    false,
                    Vec::new(),
                    Vec::new(),
                    started.elapsed().as_millis() as u64,
                    false,
                );
            }
            // If speculative failed after emitting partial text, abort cleanly instead of mixing outputs
            if emitted_bytes > 0 {
                let _ = self.app.emit(
                    "interview:event",
                    serde_json::json!({
                        "type": "answer_finish",
                        "requestId": request_id,
                        "status": "failed",
                        "error": "抢跑生成中途中断，请重试。",
                    }),
                );
                return Err(anyhow!("speculative draft failed mid-stream"));
            }
        }

        // Path 4: Full Streaming Generation (with optional Vision Screenshot, Pre-Read OCR Coding Problem, & Bounded Hybrid Retrieval!)
        let creds = match self.ai_settings.read().resolve_credentials() {
            Ok(c) => c,
            Err(err) => {
                let _ = self.app.emit(
                    "interview:event",
                    serde_json::json!({
                        "type": "answer_finish",
                        "requestId": request_id,
                        "status": "failed",
                        "error": err.to_string(),
                    }),
                );
                return Err(err);
            }
        };

        // Optional screenshot capture (stealth windows excluded by WDA_EXCLUDEFROMCAPTURE)
        let vision_image = if include_screenshot {
            let ignore = self.own_hwnds.lock().clone();
            match tokio::task::spawn_blocking(move || {
                let frame = capture_screen_bgra(&ignore)?;
                encode_frame_for_vision(&frame, 1440)
            })
            .await
            {
                Ok(Ok((b64, _w, _h))) => Some(VisionImage {
                    mime_type: "image/jpeg".to_string(),
                    base64_data: b64,
                }),
                other => {
                    let reason = match other {
                        Ok(Err(e)) => e.to_string(),
                        Err(e) => e.to_string(),
                        _ => "未知截图错误".to_string(),
                    };
                    if preread_problem.is_none() {
                        let msg = format!("屏幕截取失败：{}", reason);
                        let _ = self.app.emit(
                            "interview:event",
                            serde_json::json!({
                                "type": "answer_finish",
                                "requestId": request_id,
                                "status": "failed",
                                "error": msg,
                            }),
                        );
                        return Err(anyhow!(msg));
                    }
                    None
                }
            }
        } else {
            None
        };

        // Bounded 400ms semantic query embedding + hybrid RRF retrieval (graceful fallback to <2ms BM25!)
        let query_vec = if !creds.embedding_model.is_empty()
            && !creds.base_url.contains(".invalid")
            && vision_image.is_none()
        {
            self.ai_client
                .embed(&creds, &[resolved_question.clone()], 400)
                .await
                .ok()
                .and_then(|mut vs| vs.pop())
                .and_then(|v| normalize_unit_vec(&v))
        } else {
            None
        };

        let hits = self
            .knowledge
            .read()
            .search_hybrid(&resolved_question, query_vec.as_deref(), None, 5);
        let evidence_ids: Vec<String> = hits.iter().map(|h| h.chunk_id.clone()).collect();
        let card_followups: Vec<String> = hits
            .iter()
            .filter_map(|h| h.curated_answer.as_ref())
            .flat_map(|c| c.follow_ups.clone())
            .take(3)
            .collect();

        let (profile_ctx, resume_snippet, jd_snippet) = {
            let st = self.store.read();
            let p = st.format_profile_context(profile_id.as_deref());
            let (r, j) = st.workspace_resume_and_jd(workspace_id.as_deref());
            (
                p,
                r.chars().take(2400).collect::<String>(),
                j.chars().take(1600).collect::<String>(),
            )
        };

        let q_type = if preread_problem.is_some() {
            "algorithm"
        } else {
            classify_question_type(&resolved_question)
        };
        let sys_prompt = build_realtime_system_prompt(&RealtimePromptOptions {
            language: &language,
            question: &resolved_question,
            question_type: q_type,
            answer_length: &answer_length,
            general_knowledge: hits.is_empty() && profile_ctx.is_empty(),
            is_deep_dive_continuation: is_deep_dive,
            verified_card_text: None,
            fast_opening: None,
        });

        let mut messages = vec![ChatMessage {
            role: "system".to_string(),
            content: sys_prompt,
        }];
        // Include last 3 turns for natural follow-up coreference resolution
        for (prev_q, prev_a) in recent_turns.iter().rev().take(3).rev() {
            messages.push(ChatMessage {
                role: "user".to_string(),
                content: prev_q.clone(),
            });
            messages.push(ChatMessage {
                role: "assistant".to_string(),
                content: prev_a.chars().take(700).collect(),
            });
        }

        let mut user_blocks = Vec::new();
        if !profile_ctx.is_empty() {
            user_blocks.push(profile_ctx);
        }
        if !resume_snippet.is_empty() {
            user_blocks.push(format!("简历摘要：\n{}", resume_snippet));
        }
        if !jd_snippet.is_empty() {
            user_blocks.push(format!("目标岗位 JD：\n{}", jd_snippet));
        }
        if !hits.is_empty() {
            let ev_text = hits
                .iter()
                .map(|h| {
                    format!(
                        "[证据 {} | {}]\n{}",
                        h.title,
                        h.document_name,
                        h.content.chars().take(650).collect::<String>()
                    )
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            user_blocks.push(format!("检索到的知识库证据：\n{}", ev_text));
        }
        if let Some(prob) = &preread_problem {
            user_blocks.push(format!(
                "屏幕离线预读到的编程题面（语言：{}）：\n{}",
                prob.detected_language, prob.problem_text
            ));
        }
        user_blocks.push(format!("当前面试官问题：{}", resolved_question));
        messages.push(ChatMessage {
            role: "user".to_string(),
            content: user_blocks.join("\n\n"),
        });

        let max_tok = resolve_max_tokens(
            creds.max_answer_tokens,
            &answer_length,
            q_type,
            preread_problem.is_some(),
        );
        let app_clone = self.app.clone();
        let req_id_clone = request_id.clone();
        let msg_id_clone = assistant_msg_id.clone();

        let stream_res = self
            .ai_client
            .complete_stream(
                &creds,
                CompletionRequest {
                    messages,
                    image: vision_image,
                    use_fast_model: answer_length == "quick",
                    max_tokens: Some(max_tok),
                    temperature: 0.25,
                },
                cancel.clone(),
                |delta| {
                    let _ = app_clone.emit(
                        "interview:event",
                        serde_json::json!({
                            "type": "answer_text_delta",
                            "requestId": req_id_clone,
                            "messageId": msg_id_clone,
                            "delta": delta,
                        }),
                    );
                },
            )
            .await;

        match stream_res {
            Ok(full_text) => {
                let source = if preread_problem.is_some() {
                    "screen_ocr_fast_code"
                } else {
                    "model"
                };
                self.finish_and_persist_answer(
                    &interview_id,
                    &request_id,
                    &user_msg_id,
                    &assistant_msg_id,
                    parent_msg_id.as_deref(),
                    &resolved_question,
                    &full_text,
                    source,
                    &answer_length,
                    include_screenshot,
                    evidence_ids,
                    card_followups,
                    started.elapsed().as_millis() as u64,
                    false,
                )
            }
            Err(err) => {
                let status = if cancel.is_cancelled() {
                    "cancelled"
                } else {
                    "failed"
                };
                let _ = self.app.emit(
                    "interview:event",
                    serde_json::json!({
                        "type": "answer_finish",
                        "requestId": request_id,
                        "status": status,
                        "error": err.to_string(),
                    }),
                );
                Err(err)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_and_persist_answer(
        self: &Arc<Self>,
        interview_id: &str,
        request_id: &str,
        user_msg_id: &str,
        assistant_msg_id: &str,
        parent_msg_id: Option<&str>,
        question: &str,
        answer_text: &str,
        answer_source: &str,
        answer_length: &str,
        include_screenshot: bool,
        evidence_ids: Vec<String>,
        mut follow_ups: Vec<String>,
        latency_ms: u64,
        emit_single_delta: bool,
    ) -> Result<String> {
        if emit_single_delta {
            let _ = self.app.emit(
                "interview:event",
                serde_json::json!({
                    "type": "answer_text_delta",
                    "requestId": request_id,
                    "messageId": assistant_msg_id,
                    "delta": answer_text,
                }),
            );
        }
        let _ = self.app.emit(
            "interview:event",
            serde_json::json!({
                "type": "answer_text_end",
                "requestId": request_id,
                "messageId": assistant_msg_id,
            }),
        );

        // Update in-memory session context & populate quick follow-up chips
        if follow_ups.is_empty() {
            follow_ups = default_followups_for(question);
        }
        let compact_followups: Vec<String> = follow_ups
            .iter()
            .take(3)
            .map(|f| compact_micro_hint(f, 32))
            .collect();

        {
            let mut guard = self.active.lock();
            if let Some(s) = guard.as_mut() {
                s.last_assistant_message_id = Some(assistant_msg_id.to_string());
                s.recent_turns
                    .push_back((question.to_string(), answer_text.to_string()));
                while s.recent_turns.len() > 6 {
                    s.recent_turns.pop_front();
                }
                if s.active_answer
                    .as_ref()
                    .map(|a| a.request_id == request_id)
                    .unwrap_or(false)
                {
                    s.active_answer = None;
                }
            }
        }

        let _ = self.app.emit(
            "interview:event",
            serde_json::json!({
                "type": "answer_finish",
                "requestId": request_id,
                "messageId": assistant_msg_id,
                "status": "completed",
                "answerSource": answer_source,
                "answerLength": answer_length,
                "latencyMs": latency_ms,
                "nextFollowUps": compact_followups,
                "evidenceIds": evidence_ids,
            }),
        );

        // Persist user + assistant messages into in-memory ReplicaDataStore and trigger async flush
        {
            let now = iso_now();
            let mut st = self.store.write();
            if let Some(iv) = st
                .state
                .interviews
                .iter_mut()
                .find(|i| i.id == interview_id)
            {
                iv.answers.push(InterviewAnswerMessage {
                    id: user_msg_id.to_string(),
                    role: "user".to_string(),
                    content: question.to_string(),
                    parent_message_id: parent_msg_id.map(|s| s.to_string()),
                    answer_source: None,
                    answer_length: Some(answer_length.to_string()),
                    evidence_ids: Vec::new(),
                    include_screenshot,
                    created_at: now.clone(),
                    extra: Default::default(),
                });
                iv.answers.push(InterviewAnswerMessage {
                    id: assistant_msg_id.to_string(),
                    role: "assistant".to_string(),
                    content: answer_text.to_string(),
                    parent_message_id: Some(user_msg_id.to_string()),
                    answer_source: Some(answer_source.to_string()),
                    answer_length: Some(answer_length.to_string()),
                    evidence_ids,
                    include_screenshot: false,
                    created_at: now.clone(),
                    extra: Default::default(),
                });
                iv.updated_at = now;
            }
        }
        if let Some(s) = self.active.lock().as_ref() {
            s.store_dirty.store(true, Ordering::Release);
        }

        // Asynchronously warm Follow-Up Hot Cache Slots for next turn!
        self.spawn_followup_hot_warmup(
            assistant_msg_id.to_string(),
            question.to_string(),
            answer_text.to_string(),
            follow_ups,
        );

        Ok(answer_text.to_string())
    }

    fn spawn_followup_hot_warmup(
        self: &Arc<Self>,
        parent_msg_id: String,
        question: String,
        answer_text: String,
        follow_ups: Vec<String>,
    ) {
        let Ok(creds) = self.ai_settings.read().resolve_credentials() else {
            return;
        };
        if creds.base_url.contains(".invalid") || follow_ups.is_empty() {
            return;
        }
        // Cancel any previous turn's follow-up warmup and link new warmup to session_cancel
        let warmup_cancel = {
            let mut guard = self.active.lock();
            let Some(s) = guard.as_mut() else {
                return;
            };
            if let Some(prev) = s.warmup_cancel.take() {
                prev.cancel();
            }
            let token = s.session_cancel.child_token();
            s.warmup_cancel = Some(token.clone());
            token
        };
        let mgr = Arc::clone(self);
        let ai = self.ai_client.clone();
        tokio::spawn(async move {
            let mut slots = Vec::new();
            for (idx, fq) in follow_ups.into_iter().take(2).enumerate() {
                if warmup_cancel.is_cancelled() {
                    return;
                }
                let prompt = format!(
                    "上一轮问题：{}\n上一轮回答摘要：{}\n\n请用极简自然的真人口语（80–150字，不要列表不要标题，直给底层机制和工程取舍）提前准备好追问答案：{}",
                    question,
                    answer_text.chars().take(360).collect::<String>(),
                    fq
                );
                let res = ai
                    .complete_once(
                        &creds,
                        CompletionRequest {
                            messages: vec![
                                ChatMessage {
                                    role: "system".to_string(),
                                    content: "你是资深工程师实时面试助手，直接输出自然口语答案，严禁标题/序号/Markdown格式。".to_string(),
                                },
                                ChatMessage {
                                    role: "user".to_string(),
                                    content: prompt,
                                },
                            ],
                            image: None,
                            use_fast_model: true,
                            max_tokens: Some(260),
                            temperature: 0.25,
                        },
                        warmup_cancel.clone(),
                    )
                    .await;
                if let Ok(ans) = res {
                    let clean = ans.trim().to_string();
                    if !clean.is_empty() {
                        slots.push(HotFollowUpSlot {
                            id: format!("hot-{}-{}", parent_msg_id, idx),
                            parent_message_id: parent_msg_id.clone(),
                            micro_hint: compact_micro_hint(&fq, 28),
                            terms: tokenize_query(&fq).into_iter().collect(),
                            question: fq,
                            answer_quick: clean.clone(),
                            answer_standard: clean,
                            answer_deep: String::new(),
                        });
                    }
                }
            }
            if warmup_cancel.is_cancelled() {
                return;
            }
            if !slots.is_empty() {
                let mut guard = mgr.active.lock();
                if let Some(s) = guard.as_mut() {
                    if s.last_assistant_message_id.as_deref() == Some(&parent_msg_id) {
                        s.hot_cache.set_slots(&parent_msg_id, slots);
                        let hints = s.hot_cache.list_hints(&parent_msg_id);
                        let _ = mgr.app.emit(
                            "interview:event",
                            serde_json::json!({
                                "type": "followup_slots_ready",
                                "parentMessageId": parent_msg_id,
                                "slots": hints,
                            }),
                        );
                    }
                }
            }
        });
    }
}

fn default_followups_for(question: &str) -> Vec<String> {
    let qtype = classify_question_type(question);
    match qtype {
        "algorithm" => vec![
            "时间和空间复杂度还能不能继续优化？".to_string(),
            "输入规模放大十倍或有重复元素怎么处理？".to_string(),
        ],
        "system_design" => vec![
            "高并发写热点或缓存雪崩怎么兜底降级？".to_string(),
            "数据一致性和可用性之间你怎么取舍？".to_string(),
        ],
        _ => vec![
            "底层实现机制和最容易踩的线上坑是什么？".to_string(),
            "相比替代方案有哪些工程取舍？".to_string(),
        ],
    }
}
