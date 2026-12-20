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
use crate::knowledge::{
    match_verified_card_fast, normalize_unit_vec, resolve_allowed_document_ids, tokenize_query,
    KnowledgeIndex, SearchHit,
};
use crate::prompts::{
    build_realtime_system_prompt, classify_question_type, is_coding_request,
    is_counterfactual_question, normalize_answer_length, resolve_max_tokens, RealtimePromptOptions,
};
use crate::screen_prereader::{is_screen_coding_trigger, PreReadCodingProblem, ScreenPreReaderState};
use crate::settings::{AiSettingsStore, DesktopPrefsStore};
use crate::store::{
    iso_now, InterviewAnswerMessage, InterviewTranscriptItem, ReplicaDataStore,
};
use crate::trajectory::{
    analyze_trajectory, extract_core_terms, is_barge_in_cue, trajectory_overlap, TrajectoryAnalysis,
};
use crate::win32_stealth::{capture_screen_bgra, encode_frame_for_vision};
use crate::win_ocr;
use anyhow::{anyhow, Result};
use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use regex::Regex;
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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FollowUpChip {
    pub question: String,
    pub hint: String,
}

/// Build structured follow-up chips carrying the full untruncated `question` (for deterministic
/// <5ms hot-cache matching on click) alongside a compact 32-char display `hint`.
pub fn build_followup_chips(follow_ups: &[String]) -> Vec<FollowUpChip> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in follow_ups {
        let q = raw.trim();
        if q.is_empty() || !seen.insert(q.to_string()) {
            continue;
        }
        out.push(FollowUpChip {
            question: q.to_string(),
            hint: compact_micro_hint(q, 32),
        });
        if out.len() >= 3 {
            break;
        }
    }
    out
}

static NEGATION_CONSTRAINT_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:不用|不能用|不要用|不准用|不许用|禁止(?:使用|用)?|不借助|不依赖|没有.{1,12}时|在没有.{1,14}下|除了.{1,18}(?:以外|之外|还有))").unwrap()
});
static MULTI_QUESTION_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[？?].+[？?]").unwrap());

fn card_passes_direct_guards(question: &str, card_header: &str, spoken_text: &str) -> bool {
    if is_counterfactual_question(question) {
        return false;
    }
    if MULTI_QUESTION_RE.is_match(question) && !MULTI_QUESTION_RE.is_match(card_header) {
        return false;
    }
    if NEGATION_CONSTRAINT_RE.is_match(question) && !NEGATION_CONSTRAINT_RE.is_match(card_header) {
        return false;
    }
    if is_coding_request(question) && !spoken_text.contains("```") {
        return false;
    }
    true
}

/// Determine whether a question is genuinely a deep-dive continuation of the immediately
/// preceding turn rather than a brand-new topic that happens to contain words like "底层原理".
pub fn is_deep_dive_continuation(
    question: &str,
    traj: &TrajectoryAnalysis,
    recent_turns: &[(String, String)],
    explicit_deep_dive: bool,
) -> bool {
    if explicit_deep_dive {
        return true;
    }
    if !traj.is_deep_dive || recent_turns.is_empty() {
        return false;
    }
    let Some((prev_q, prev_a)) = recent_turns.last() else {
        return false;
    };
    let mut prev_terms = extract_core_terms(prev_q);
    let prev_a_head: String = prev_a.chars().take(240).collect();
    prev_terms.extend(extract_core_terms(&prev_a_head));

    if traj.core_terms.is_empty() {
        return true;
    }
    if traj.core_terms.intersection(&prev_terms).next().is_some() {
        return true;
    }
    // Short anaphoric follow-ups ("再展开细说一下底层细节？") with no new ASCII technical entity
    let has_new_ascii_entity = traj
        .core_terms
        .iter()
        .any(|t| t.is_ascii() && !prev_terms.contains(t));
    !has_new_ascii_entity && question.chars().count() <= 18
}

/// Path 2 gate: high-confidence lexical direct-hit on verified personal/shared cards,
/// explicitly bypassed for screenshots, deep-dive continuations, screen coding problems,
/// What-if counterfactuals, negation constraints, multi-part questions, and unconfirmed personal cards.
pub fn select_lexical_curated_direct_hit(
    store: &ReplicaDataStore,
    profile_id: Option<&str>,
    question: &str,
    answer_length: &str,
    include_screenshot: bool,
    is_deep_dive: bool,
    has_preread_problem: bool,
) -> Option<(String, String, Vec<String>)> {
    if include_screenshot
        || is_deep_dive
        || has_preread_problem
        || is_counterfactual_question(question)
    {
        return None;
    }
    let (card, text, score) = match_verified_card_fast(store, profile_id, question, answer_length)?;
    if score < 0.72 {
        return None;
    }
    if card.kind == "personal" && card.status != "confirmed" {
        return None;
    }
    let header = format!(
        "{} {} {}",
        card.title,
        card.question,
        card.aliases.join(" ")
    );
    if !card_passes_direct_guards(question, &header, &text) {
        return None;
    }
    Some((card.id.clone(), text, card.follow_ups.clone()))
}

/// Path 4 gate: high-confidence semantic multi-vector curated card direct-hit after `search_hybrid`.
/// Evaluates eligible curated hits by `direct_semantic_score` (ignoring `followup`-only matches),
/// requires strong `>= 0.78` confidence, clear separation from the strongest competing distinct
/// document (excluding the card's own source document), and passes counterfactual/negation/coding guards.
pub fn select_semantic_curated_direct_hit(
    hits: &[SearchHit],
    question: &str,
    answer_length: &str,
    include_screenshot: bool,
    is_deep_dive: bool,
    has_preread_problem: bool,
    store: Option<&ReplicaDataStore>,
) -> Option<(String, String, Vec<String>, String)> {
    if include_screenshot
        || is_deep_dive
        || has_preread_problem
        || is_counterfactual_question(question)
    {
        return None;
    }

    let mut best_candidate: Option<(&SearchHit, f64, String, Vec<String>, String)> = None;
    for hit in hits {
        if hit.follow_up_only_match {
            continue;
        }
        let Some(direct_sem) = hit.direct_semantic_score.or(hit.semantic_score) else {
            continue;
        };
        if direct_sem < 0.78 {
            continue;
        }
        let Some(curated) = hit.curated_answer.as_ref() else {
            continue;
        };
        if curated.direct_answer == Some(false) {
            continue;
        }
        if curated.kind == "personal" && curated.status != "confirmed" {
            continue;
        }
        let Some(spoken) = curated
            .spoken_answers
            .as_ref()
            .and_then(|sa| sa.pick(answer_length))
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let header = format!(
            "{} {} {}",
            curated.title,
            curated.question,
            curated.aliases.join(" ")
        );
        if !card_passes_direct_guards(question, &header, spoken) {
            continue;
        }
        if best_candidate
            .as_ref()
            .map(|(_, s, ..)| direct_sem > *s)
            .unwrap_or(true)
        {
            best_candidate = Some((
                hit,
                direct_sem,
                curated.card_id.clone(),
                curated.follow_ups.clone(),
                spoken.to_string(),
            ));
        }
    }

    let (top, top_sem, card_id, follow_ups, spoken) = best_candidate?;

    // Resolve the card's own raw source document ID so it does not falsely block its own curated card
    let own_source_doc_id = store.and_then(|st| {
        st.state
            .personal_library
            .cards
            .iter()
            .find(|c| c.id == card_id && !c.source_id.is_empty())
            .map(|c| format!("source-{}", c.source_id))
    });

    let second_sem = hits
        .iter()
        .filter(|h| {
            h.document_id != top.document_id
                && own_source_doc_id.as_deref() != Some(h.document_id.as_str())
        })
        .filter_map(|h| h.direct_semantic_score.or(h.semantic_score))
        .fold(0.0_f64, f64::max);
    let min_margin = if top_sem >= 0.88 { 0.025 } else { 0.04 };
    if second_sem > 0.0 && (top_sem - second_sem) < min_margin {
        return None;
    }

    Some((card_id, spoken, follow_ups, top.chunk_id.clone()))
}

/// Decide whether speculative LLM pre-warming should be skipped because an instant local hit
/// (verified card direct-hit or parent-scoped hot follow-up slot) is already ready.
#[allow(clippy::too_many_arguments)]
pub fn has_instant_local_hit_ready(
    store: &ReplicaDataStore,
    hot_cache: &FollowUpHotCache,
    profile_id: Option<&str>,
    parent_message_id: Option<&str>,
    recent_turns: &[(String, String)],
    question: &str,
    answer_length: &str,
    traj: &TrajectoryAnalysis,
) -> bool {
    if answer_length != "deep"
        && hot_cache
            .match_slot(question, parent_message_id, answer_length)
            .is_some()
    {
        return true;
    }
    let deep_cont = is_deep_dive_continuation(question, traj, recent_turns, false);
    !deep_cont
        && !traj.is_visual_deictic
        && select_lexical_curated_direct_hit(
            store,
            profile_id,
            question,
            answer_length,
            false,
            false,
            false,
        )
        .is_some()
}

/// Apply an interviewer barge-in cue ("等等/先不聊这个/换个问题") to session state:
/// clears stale setup prefix, cancels off-topic speculative draft & follow-up warmup,
/// clears stale hot-cache slots and auto-trigger cooldown on topic pivot, and cancels any active
/// streaming answer that belongs to an older topic (without self-cancelling an already-started
/// answer for this exact barge-in question). Returns cancelled `request_id` if an active answer stopped.
fn apply_barge_in_to_session(
    s: &mut RealtimeSessionInner,
    question: &str,
    traj: &TrajectoryAnalysis,
) -> Option<String> {
    s.pending_interviewer_prefix = None;

    let last_terms = extract_core_terms(&s.last_answered_question);
    let same_topic = s.last_answered_question == question
        || (!traj.core_terms.is_empty()
            && trajectory_overlap(&last_terms, &traj.core_terms) >= 0.55);

    if !same_topic {
        if let Some(wc) = s.warmup_cancel.take() {
            wc.cancel();
        }
        s.hot_cache.clear();
        s.last_auto_trigger_at = None;
    }

    if let Some(spec) = s.speculative.take() {
        let keep_spec = !traj.core_terms.is_empty()
            && trajectory_overlap(&spec.core_terms, &traj.core_terms) >= 0.65;
        if keep_spec {
            s.speculative = Some(spec);
        } else {
            spec.cancel.cancel();
        }
    }

    if s.active_answer.is_some() && !same_topic {
        if let Some(active) = s.active_answer.take() {
            active.cancel.cancel();
            return Some(active.request_id);
        }
    }
    None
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
                    if meter_tick.is_multiple_of(2) {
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
                        if is_barge_in_cue(&norm) {
                            // Barge-in pivot ("等等/先不聊这个/换个问题"): drop any stale setup prefix
                            // immediately so old topic context is never mixed into the new utterance.
                            s.pending_interviewer_prefix = None;
                        } else if let Some((ref prefix, ts)) = s.pending_interviewer_prefix {
                            // Combine recent dangling setup clause (<=14s old) so 2-sentence interviewer
                            // questions keep full topic context (e.g. "我看你用了 Redis" + "穿透怎么防？")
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

                // Act on interviewer barge-in cues ("等等/先不聊这个/换个问题") immediately:
                // clear stale prefix, abort off-topic speculative draft, and stop stale active stream.
                if traj.is_barge_in {
                    let cancelled_req = {
                        let mut guard = self.active.lock();
                        guard
                            .as_mut()
                            .and_then(|s| apply_barge_in_to_session(s, &combined_question, &traj))
                    };
                    if let Some(req_id) = cancelled_req {
                        let _ = self.app.emit(
                            "interview:event",
                            serde_json::json!({
                                "type": "answer_finish",
                                "requestId": req_id,
                                "status": "cancelled",
                            }),
                        );
                    }
                }

                // Retain dangling setup clauses briefly so the following sentence inherits the topic
                if is_final {
                    let mut guard = self.active.lock();
                    if let Some(s) = guard.as_mut() {
                        if traj.is_barge_in && !traj.has_question_cue {
                            s.pending_interviewer_prefix = None;
                        } else if traj.is_dangling || !traj.has_question_cue {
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
                            let allowed =
                                resolve_allowed_document_ids(&st, &idx, profile_id.as_deref());
                            let hits = idx.search_fast(&combined_question, allowed.as_ref(), 2);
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
                // (skipped when a local verified card or follow-up hot slot already has an instant hit)
                if !is_final && auto_mode == "auto" && traj.ready_for_speculative_draft {
                    let local_ready = {
                        let st = self.store.read();
                        let mut guard = self.active.lock();
                        if let Some(s) = guard.as_mut() {
                            let recent_vec: Vec<(String, String)> =
                                s.recent_turns.iter().cloned().collect();
                            let ready = has_instant_local_hit_ready(
                                &st,
                                &s.hot_cache,
                                profile_id.as_deref(),
                                s.last_assistant_message_id.as_deref(),
                                &recent_vec,
                                &combined_question,
                                &answer_length,
                                &traj,
                            );
                            if ready {
                                if let Some(stale) = s.speculative.take() {
                                    stale.cancel.cancel();
                                }
                            }
                            ready
                        } else {
                            true
                        }
                    };
                    if !local_ready {
                        self.maybe_start_speculative_draft(
                            &combined_question,
                            &traj.core_terms,
                            &answer_length,
                        );
                    }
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
            let (p_ctx, h_txt) = {
                let st = self.store.read();
                let idx = self.knowledge.read();
                let p_ctx = st.format_profile_context(s.personal_profile_id.as_deref());
                let allowed =
                    resolve_allowed_document_ids(&st, &idx, s.personal_profile_id.as_deref());
                let hits = idx.search_fast(question, allowed.as_ref(), 4);
                let h_txt = hits
                    .iter()
                    .map(|h| {
                        format!(
                            "[{}] {}",
                            h.title,
                            h.content.chars().take(420).collect::<String>()
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n\n");
                (p_ctx, h_txt)
            };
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
            let recent_turns_vec: Vec<(String, String)> =
                s.recent_turns.iter().cloned().collect();
            let deep_dive_cont = is_deep_dive_continuation(&q, &traj, &recent_turns_vec, is_dd);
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
                deep_dive_cont,
                recent_turns_vec,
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
        // Bypassed for What-if counterfactual questions so the LLM reasons through evolution scenarios.
        let direct_card = {
            let st = self.store.read();
            select_lexical_curated_direct_hit(
                &st,
                profile_id.as_deref(),
                &resolved_question,
                &answer_length,
                include_screenshot,
                is_deep_dive,
                preread_problem.is_some(),
            )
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
                .embed(&creds, std::slice::from_ref(&resolved_question), 400)
                .await
                .ok()
                .and_then(|mut vs| vs.pop())
                .and_then(|v| normalize_unit_vec(&v))
        } else {
            None
        };

        let (hits, semantic_direct_hit) = {
            let st = self.store.read();
            let idx = self.knowledge.read();
            let allowed = resolve_allowed_document_ids(&st, &idx, profile_id.as_deref());
            let all_hits =
                idx.search_hybrid(&resolved_question, query_vec.as_deref(), allowed.as_ref(), 8);
            let direct = select_semantic_curated_direct_hit(
                &all_hits,
                &resolved_question,
                &answer_length,
                include_screenshot,
                is_deep_dive,
                preread_problem.is_some(),
                Some(&st),
            );
            (all_hits.into_iter().take(5).collect::<Vec<_>>(), direct)
        };

        // Path 4a: Multi-vector semantic curated card direct-hit (zero-LLM paraphrased card match!)
        if let Some((_card_id, card_answer, follow_ups, chunk_id)) = semantic_direct_hit {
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
                vec![chunk_id],
                follow_ups,
                started.elapsed().as_millis() as u64,
                true,
            );
        }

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
                if cancel.is_cancelled() {
                    let _ = self.app.emit(
                        "interview:event",
                        serde_json::json!({
                            "type": "answer_finish",
                            "requestId": request_id,
                            "status": "cancelled",
                        }),
                    );
                } else {
                    let _ = self.app.emit(
                        "interview:event",
                        serde_json::json!({
                            "type": "answer_finish",
                            "requestId": request_id,
                            "status": "failed",
                            "error": err.to_string(),
                        }),
                    );
                }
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

        // Update in-memory session context & populate structured quick follow-up chips
        if follow_ups.is_empty() {
            follow_ups = default_followups_for(question);
        }
        let followup_chips = build_followup_chips(&follow_ups);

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
                "nextFollowUps": followup_chips,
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

        // Asynchronously warm Follow-Up Hot Cache Slots for next turn using deduplicated chip questions!
        let warmup_questions: Vec<String> = followup_chips
            .iter()
            .map(|c| c.question.clone())
            .collect();
        self.spawn_followup_hot_warmup(
            assistant_msg_id.to_string(),
            question.to_string(),
            answer_text.to_string(),
            warmup_questions,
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{LocalDataCipher, OsCryptStore};
    use crate::knowledge::{AnchorEmbedding, CuratedAnswerHit};
    use crate::store::{PersonalCard, PersonalProfile, SpokenAnswers};
    use serde_json::Value;
    use tempfile::tempdir;

    fn make_test_store_with_card() -> (tempfile::TempDir, ReplicaDataStore, String) {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let replica_dir = dir.path().join("replica-service");
        let cipher = LocalDataCipher::initialize(replica_dir.join("key.json"), &crypt).unwrap();
        let mut store = ReplicaDataStore::initialize(replica_dir, cipher).unwrap();
        let pid = "profile-main".to_string();
        store.state.personal_library.profiles.push(PersonalProfile {
            id: pid.clone(),
            name: "测试档案".to_string(),
            ..Default::default()
        });
        store.state.personal_library.cards.push(PersonalCard {
            id: "card-redis-penetration".to_string(),
            profile_id: pid.clone(),
            title: "Redis 缓存穿透防护".to_string(),
            question: "Redis 缓存穿透怎么防？".to_string(),
            summary: "用布隆过滤器加空值缓存防止不存在的 key 打穿数据库。".to_string(),
            spoken_answers: Some(SpokenAnswers {
                quick: Some("先用布隆过滤器把肯定不存在的 key 拦在内存外，再配短 TTL 空对象兜底。".to_string()),
                standard: Some("缓存穿透最怕恶意查库里不存在的 key，我们用布隆过滤器提前拦截，再对偶发漏网的空结果缓存短 TTL。".to_string()),
                deep: Some("深度剖析布隆过滤器误判率与空值兜底方案。".to_string()),
            }),
            aliases: vec!["缓存穿透如何防".to_string()],
            follow_ups: vec![
                "高并发场景下布隆过滤器本身不支持直接删除元素且存在一定误判率时，你们在生产环境是怎么平滑重建和兜底的？".to_string(),
            ],
            status: "ready".to_string(),
            ..Default::default()
        });
        (dir, store, pid)
    }

    #[test]
    fn counterfactual_what_if_bypasses_static_lexical_and_semantic_direct_hits() {
        let (_dir, store, pid) = make_test_store_with_card();

        // Direct non-counterfactual question hits lexical direct card
        let direct = select_lexical_curated_direct_hit(
            &store,
            Some(&pid),
            "Redis 缓存穿透怎么防？",
            "standard",
            false,
            false,
            false,
        );
        assert!(direct.is_some());

        // Counterfactual What-if question MUST bypass static lexical card
        let what_if_q = "如果让你把这套 Redis 缓存穿透方案改成多级本地缓存并迁移到千万级 QPS，你会怎么改？";
        assert!(is_counterfactual_question(what_if_q));
        let lex_bypass = select_lexical_curated_direct_hit(
            &store,
            Some(&pid),
            what_if_q,
            "standard",
            false,
            false,
            false,
        );
        assert!(lex_bypass.is_none());

        // Counterfactual What-if question MUST also bypass semantic curated card direct-hit
        let hit = SearchHit {
            chunk_id: "personal-card-redis-penetration:0".to_string(),
            document_id: "personal-card-redis-penetration".to_string(),
            document_name: "Redis 缓存穿透防护".to_string(),
            title: "Redis 缓存穿透防护".to_string(),
            content: "布隆过滤器防缓存穿透".to_string(),
            source_type: "personal-card".to_string(),
            score: 0.02,
            semantic_score: Some(0.92),
            direct_semantic_score: Some(0.92),
            follow_up_only_match: false,
            curated_answer: Some(CuratedAnswerHit {
                card_id: "card-redis-penetration".to_string(),
                title: "Redis 缓存穿透防护".to_string(),
                project: "bagu-redis".to_string(),
                question: "Redis 缓存穿透怎么防？".to_string(),
                summary: "布隆过滤器".to_string(),
                spoken_answers: Some(SpokenAnswers {
                    quick: Some("速答文本".to_string()),
                    standard: Some("标准文本".to_string()),
                    deep: None,
                }),
                aliases: vec![],
                follow_ups: vec![],
                kind: "knowledge".to_string(),
                status: "ready".to_string(),
                contribution_status: None,
                direct_answer: Some(true),
            }),
        };
        assert!(select_semantic_curated_direct_hit(
            std::slice::from_ref(&hit),
            what_if_q,
            "standard",
            false,
            false,
            false,
            Some(&store),
        )
        .is_none());

        // Negation constraint ("不用布隆过滤器...") MUST also bypass both lexical & semantic direct-hits
        let negation_q = "不用布隆过滤器怎么防 Redis 缓存穿透？";
        assert!(select_lexical_curated_direct_hit(
            &store,
            Some(&pid),
            negation_q,
            "standard",
            false,
            false,
            false,
        )
        .is_none());
        assert!(select_semantic_curated_direct_hit(
            std::slice::from_ref(&hit),
            negation_q,
            "standard",
            false,
            false,
            false,
            Some(&store),
        )
        .is_none());

        // Coding request on a conceptual card without a code block MUST bypass direct-hit
        assert!(select_semantic_curated_direct_hit(
            std::slice::from_ref(&hit),
            "手写一个 Redis 布隆过滤器防缓存穿透的 Python 代码",
            "standard",
            false,
            false,
            false,
            Some(&store),
        )
        .is_none());
    }

    #[test]
    fn semantic_multivector_curated_card_direct_hit_requires_confidence_and_separation() {
        let dir = tempdir().unwrap();
        let crypt = OsCryptStore::initialize(dir.path()).unwrap();
        let cipher = LocalDataCipher::initialize(dir.path().join("key.json"), &crypt).unwrap();
        let mut idx = KnowledgeIndex::initialize(dir.path().join("idx.json"), cipher).unwrap();

        let card_a = PersonalCard {
            id: "c-mvcc".to_string(),
            profile_id: "p1".to_string(),
            title: "InnoDB MVCC 原理".to_string(),
            question: "InnoDB 的 MVCC 是怎么实现的？".to_string(),
            summary: "undo log 版本链加 ReadView 可见性判断。".to_string(),
            spoken_answers: Some(SpokenAnswers {
                quick: Some("InnoDB 靠隐藏事务 ID、undo log 版本链和 ReadView 实现无锁快照读。".to_string()),
                standard: Some("MVCC 本质是给每行记录挂 undo log 版本链，查询时生成 ReadView 比对活跃事务列表来决定哪个历史版本可见。".to_string()),
                deep: None,
            }),
            follow_ups: vec!["RC 和 RR 隔离级别下 ReadView 的生成时机有什么区别？".to_string()],
            status: "ready".to_string(),
            ..Default::default()
        };
        let card_b = PersonalCard {
            id: "c-redolog".to_string(),
            profile_id: "p1".to_string(),
            title: "Redo Log 两阶段提交".to_string(),
            question: "MySQL Redo Log 和 Binlog 怎么保证一致？".to_string(),
            summary: "两阶段提交保证崩溃恢复一致性。".to_string(),
            spoken_answers: Some(SpokenAnswers {
                quick: Some("通过 prepare 和 commit 两阶段提交对齐 Redo Log 和 Binlog。".to_string()),
                standard: Some("两阶段提交让崩溃恢复时能依据 Binlog 是否完整来决定重放还是回滚。".to_string()),
                deep: None,
            }),
            status: "ready".to_string(),
            ..Default::default()
        };
        idx.stage_personal_card(&card_a).unwrap();
        idx.stage_personal_card(&card_b).unwrap();
        idx.commit_staged().unwrap();

        // Attach multi-vector anchor embeddings (including a followup anchor!) to card A and distinct vector to card B
        let vec_a = normalize_unit_vec(&[0.98, 0.14, 0.0, 0.0]).unwrap();
        let vec_a_followup = normalize_unit_vec(&[0.0, 0.0, 0.99, 0.10]).unwrap();
        let vec_b = normalize_unit_vec(&[0.20, 0.98, 0.0, 0.0]).unwrap();
        if let Some(doc_a) = idx.state.documents.get_mut("personal-c-mvcc") {
            doc_a.chunks[0].anchor_embeddings = Some(vec![
                AnchorEmbedding {
                    kind: Some("alias".to_string()),
                    text: Some("MySQL 快照读怎么做到读写不互相阻塞".to_string()),
                    weight: Some(1.0),
                    vector: Value::Null,
                    unpacked: Some(vec_a.clone()),
                    extra: Default::default(),
                },
                AnchorEmbedding {
                    kind: Some("followup".to_string()),
                    text: Some("RC 和 RR 隔离级别下 ReadView 的生成时机有什么区别？".to_string()),
                    weight: Some(0.82),
                    vector: Value::Null,
                    unpacked: Some(vec_a_followup.clone()),
                    extra: Default::default(),
                },
            ]);
        }
        if let Some(doc_b) = idx.state.documents.get_mut("personal-c-redolog") {
            doc_b.chunks[0].unpacked_embedding = Some(vec_b);
        }

        // Paraphrased query with almost zero lexical overlap hits card A via multi-vector alias anchor!
        let q_vec = normalize_unit_vec(&[0.97, 0.18, 0.0, 0.0]).unwrap();
        let hits = idx.search_hybrid("读写并发不加锁是怎么看到历史快照的", Some(&q_vec), None, 5);
        assert_eq!(hits[0].document_id, "personal-c-mvcc");
        assert!(!hits[0].follow_up_only_match);

        let selected = select_semantic_curated_direct_hit(
            &hits,
            "读写并发不加锁是怎么看到历史快照的",
            "quick",
            false,
            false,
            false,
            None,
        );
        let (card_id, spoken, follow_ups, _chunk_id) = selected.expect("expected semantic direct hit");
        assert_eq!(card_id, "c-mvcc");
        assert!(spoken.contains("ReadView"));
        assert_eq!(follow_ups.len(), 1);

        // Query matching ONLY the followup anchor (weight 0.82, rawSim ~ 1.0 -> 0.82 >= 0.78)
        // MUST NOT falsely parrot the parent card's main answer!
        let fu_hits = idx.search_hybrid(
            "RC 和 RR 隔离级别下 ReadView 的生成时机有什么区别",
            Some(&vec_a_followup),
            None,
            5,
        );
        let mvcc_fu = fu_hits
            .iter()
            .find(|h| h.document_id == "personal-c-mvcc")
            .expect("parent card should still be retrieved as context evidence");
        assert!(mvcc_fu.follow_up_only_match);
        assert!(select_semantic_curated_direct_hit(
            &fu_hits,
            "RC 和 RR 隔离级别下 ReadView 的生成时机有什么区别",
            "quick",
            false,
            false,
            false,
            None,
        )
        .is_none());

        // Even if a non-curated lexical hit outranks curated card A in RRF (hits[0] has no curated_answer
        // and low semantic score), curated card A at hits[1] with strong direct_semantic_score MUST still hit!
        let non_curated_top = SearchHit {
            chunk_id: "notes-1:0".to_string(),
            document_id: "notes-1".to_string(),
            document_name: "notes.md".to_string(),
            title: "杂记".to_string(),
            content: "读写并发笔记".to_string(),
            source_type: "text".to_string(),
            score: 0.05,
            semantic_score: Some(0.62),
            direct_semantic_score: Some(0.62),
            follow_up_only_match: false,
            curated_answer: None,
        };
        let mut reordered = vec![non_curated_top];
        reordered.extend(hits.clone());
        let selected_rank2 = select_semantic_curated_direct_hit(
            &reordered,
            "读写并发不加锁是怎么看到历史快照的",
            "quick",
            false,
            false,
            false,
            None,
        );
        assert_eq!(selected_rank2.expect("rank-2 curated card should hit").0, "c-mvcc");

        // If #2 competing card is too close semantically (ambiguous), MUST NOT direct-hit
        let mut ambiguous_hits = hits.clone();
        ambiguous_hits[0].semantic_score = Some(0.81);
        ambiguous_hits[0].direct_semantic_score = Some(0.81);
        ambiguous_hits[1].semantic_score = Some(0.79);
        ambiguous_hits[1].direct_semantic_score = Some(0.79);
        assert!(select_semantic_curated_direct_hit(
            &ambiguous_hits,
            "数据库日志和并发快照机制",
            "quick",
            false,
            false,
            false,
            None,
        )
        .is_none());

        // Below 0.78 threshold MUST NOT direct-hit
        let mut low_hits = hits;
        low_hits[0].semantic_score = Some(0.74);
        low_hits[0].direct_semantic_score = Some(0.74);
        assert!(select_semantic_curated_direct_hit(
            &low_hits,
            "读写并发不加锁是怎么看到历史快照的",
            "quick",
            false,
            false,
            false,
            None,
        )
        .is_none());
    }

    #[test]
    fn deep_dive_continuation_does_not_block_fresh_turn1_principle_questions() {
        let q_turn1 = "InnoDB MVCC 的底层原理是什么？";
        let traj1 = analyze_trajectory(q_turn1);
        assert!(traj1.is_deep_dive, "contains 底层原理 keyword");
        // Turn 1 (no history): MUST NOT be treated as a deep-dive continuation!
        assert!(!is_deep_dive_continuation(q_turn1, &traj1, &[], false));

        // Turn 2 switching to an unrelated topic (Redis -> InnoDB MVCC) MUST NOT be a continuation!
        let history = vec![(
            "Redis 缓存穿透怎么防？".to_string(),
            "用布隆过滤器把不存在的 key 提前拦在内存外。".to_string(),
        )];
        assert!(!is_deep_dive_continuation(q_turn1, &traj1, &history, false));

        // Turn 2 drilling deeper on Redis OR short anaphoric follow-up IS a continuation!
        let q_same = "展开细说一下布隆过滤器的底层原理？";
        let traj_same = analyze_trajectory(q_same);
        assert!(is_deep_dive_continuation(q_same, &traj_same, &history, false));

        let q_anaphoric = "能再细说一下底层细节吗？";
        let traj_anaph = analyze_trajectory(q_anaphoric);
        assert!(is_deep_dive_continuation(q_anaphoric, &traj_anaph, &history, false));
    }

    #[test]
    fn followup_chips_preserve_full_question_and_hit_hot_slot_deterministically() {
        let long_followup = "高并发场景下布隆过滤器本身不支持直接删除元素且存在一定误判率时，你们在生产环境是怎么平滑重建和兜底的？";
        assert!(long_followup.chars().count() > 40);

        let chips = build_followup_chips(&[long_followup.to_string()]);
        assert_eq!(chips.len(), 1);
        assert_eq!(chips[0].question, long_followup);
        assert!(chips[0].hint.ends_with('…'));
        assert!(chips[0].hint.chars().count() <= 32);

        let mut cache = FollowUpHotCache::default();
        cache.set_slots(
            "msg-42",
            vec![HotFollowUpSlot {
                id: "hot-1".to_string(),
                parent_message_id: "msg-42".to_string(),
                question: long_followup.to_string(),
                micro_hint: chips[0].hint.clone(),
                answer_quick: "双缓冲异步全量重建布隆过滤器并原子切换指针，线上误判靠底库兜底。".to_string(),
                answer_standard: "双缓冲异步全量重建布隆过滤器并原子切换指针。".to_string(),
                answer_deep: String::new(),
                terms: tokenize_query(long_followup).into_iter().collect(),
            }],
        );

        // Sending full question from FollowUpChip.question hits hot slot deterministically
        let hit = cache.match_slot(&chips[0].question, Some("msg-42"), "quick");
        assert!(hit.is_some());
        assert!(hit.unwrap().1.contains("双缓冲"));
    }

    #[test]
    fn skips_speculative_draft_when_verified_card_or_hot_slot_already_ready() {
        let (_dir, store, pid) = make_test_store_with_card();
        let mut hot_cache = FollowUpHotCache::default();
        // Use the actual default follow-up chip containing "底层实现" (which sets traj.is_deep_dive = true!)
        let fq = "底层实现机制和最容易踩的线上坑是什么？";
        hot_cache.set_slots(
            "msg-parent-9",
            vec![HotFollowUpSlot {
                id: "s1".to_string(),
                parent_message_id: "msg-parent-9".to_string(),
                question: fq.to_string(),
                micro_hint: fq.to_string(),
                answer_quick: "通过扩大 bit 数组长度和合理选择哈希函数数量把误判率压到 0.1% 以下。".to_string(),
                answer_standard: "标准".to_string(),
                answer_deep: String::new(),
                terms: tokenize_query(fq).into_iter().collect(),
            }],
        );

        // Case 1: Verified card ready -> skip speculative LLM call
        let q_card = "Redis 缓存穿透怎么防？";
        let traj_card = analyze_trajectory(q_card);
        assert!(has_instant_local_hit_ready(
            &store,
            &hot_cache,
            Some(&pid),
            Some("msg-parent-9"),
            &[],
            q_card,
            "standard",
            &traj_card,
        ));

        // Case 2: Hot follow-up slot ready (even when question has deep-dive keywords!) -> skip speculative LLM call
        let traj_hot = analyze_trajectory(fq);
        assert!(traj_hot.is_deep_dive);
        assert!(has_instant_local_hit_ready(
            &store,
            &hot_cache,
            Some(&pid),
            Some("msg-parent-9"),
            &[],
            fq,
            "quick",
            &traj_hot,
        ));

        // Case 3: Novel question (or What-if counterfactual) -> allow speculative draft
        let q_novel = "如果让你把 Redis 缓存穿透方案改成分布式本地缓存怎么设计？";
        let traj_novel = analyze_trajectory(q_novel);
        assert!(!has_instant_local_hit_ready(
            &store,
            &hot_cache,
            Some(&pid),
            Some("msg-parent-9"),
            &[],
            q_novel,
            "standard",
            &traj_novel,
        ));
    }

    #[test]
    fn barge_in_clears_prefix_and_cancels_stale_speculative_and_old_active_answer_without_self_cancelling() {
        let session_cancel = CancellationToken::new();
        let stale_spec_cancel = session_cancel.child_token();
        let old_active_cancel = session_cancel.child_token();
        let old_warmup_cancel = session_cancel.child_token();

        let mut hot_cache = FollowUpHotCache::default();
        hot_cache.set_slots(
            "msg-redis-1",
            vec![HotFollowUpSlot {
                id: "hot-old".to_string(),
                parent_message_id: "msg-redis-1".to_string(),
                question: "相比替代方案有哪些工程取舍？".to_string(),
                micro_hint: "相比替代方案有哪些工程取舍".to_string(),
                answer_quick: "旧 Redis 追问".to_string(),
                answer_standard: "旧 Redis 追问".to_string(),
                answer_deep: String::new(),
                terms: tokenize_query("相比替代方案有哪些工程取舍？").into_iter().collect(),
            }],
        );

        let mut session = RealtimeSessionInner {
            interview_id: "iv-1".to_string(),
            workspace_id: None,
            personal_profile_id: None,
            title: "Test".to_string(),
            language: "zh-CN".to_string(),
            started_at: iso_now(),
            started_instant: Instant::now(),
            automation_mode: "auto".to_string(),
            answer_length: "standard".to_string(),
            asr_state: "ready".to_string(),
            asr_model: "paraformer-realtime-v2".to_string(),
            screen_preread_enabled: true,
            dynamic_terms: vec![],
            latest_interviewer_text: String::new(),
            latest_interviewer_final: false,
            pending_interviewer_prefix: Some(("我看你简历里用了 Redis 缓存".to_string(), Instant::now())),
            last_answered_question: "Redis 缓存穿透怎么防？".to_string(),
            last_auto_trigger_at: Some(Instant::now()),
            last_assistant_message_id: Some("msg-redis-1".to_string()),
            recent_turns: VecDeque::new(),
            hot_cache,
            prereader: ScreenPreReaderState::default(),
            active_answer: Some(ActiveAnswerTask {
                request_id: "req-redis-old".to_string(),
                cancel: old_active_cancel.clone(),
            }),
            speculative: Some(SpeculativeDraft {
                core_terms: extract_core_terms("Redis 缓存穿透怎么防？"),
                answer_length: "standard".to_string(),
                cancel: stale_spec_cancel.clone(),
                state: Arc::new(Mutex::new(SpeculativeState {
                    text: String::new(),
                    finished: false,
                    failed: false,
                })),
                notify: Arc::new(Notify::new()),
            }),
            warmup_cancel: Some(old_warmup_cancel.clone()),
            store_dirty: Arc::new(AtomicBool::new(false)),
            session_cancel: session_cancel.clone(),
            _audio_handle: None,
        };

        // Interviewer barges in to pivot to Kafka
        let barge_q = "等等，先不聊这个，换个问题，Kafka 怎么保证消息不丢失？";
        let traj = analyze_trajectory(barge_q);
        assert!(traj.is_barge_in);

        let cancelled = apply_barge_in_to_session(&mut session, barge_q, &traj);
        assert_eq!(cancelled.as_deref(), Some("req-redis-old"));
        assert!(old_active_cancel.is_cancelled());
        assert!(stale_spec_cancel.is_cancelled());
        assert!(old_warmup_cancel.is_cancelled());
        assert!(session.pending_interviewer_prefix.is_none());
        assert!(session.speculative.is_none());
        assert!(session.active_answer.is_none());
        // Cooldown MUST reset and stale hot cache MUST clear on topic pivot!
        assert!(session.last_auto_trigger_at.is_none());
        assert!(session
            .hot_cache
            .match_slot("相比替代方案有哪些工程取舍？", Some("msg-redis-1"), "quick")
            .is_none());

        // Now suppose an active answer has ALREADY started for this exact Kafka barge-in question:
        // arriving final ASR with the same barge-in text MUST NOT self-cancel!
        let kafka_cancel = session_cancel.child_token();
        session.last_answered_question = barge_q.to_string();
        session.active_answer = Some(ActiveAnswerTask {
            request_id: "req-kafka-new".to_string(),
            cancel: kafka_cancel.clone(),
        });
        let cancelled2 = apply_barge_in_to_session(&mut session, barge_q, &traj);
        assert!(cancelled2.is_none());
        assert!(!kafka_cancel.is_cancelled());
        assert!(session.active_answer.is_some());
    }
}
