//! Async DashScope Realtime ASR WebSocket client (`paraformer-realtime-v2`, `fun-asr-realtime`,
//! `qwen-audio-3.0-asr-flash-streaming`) with automatic fallback to `paraformer-realtime-v2`,
//! speech clarity HPF+AGC conditioning, bounded reconnect PCM buffering, and reconnect backoff.

use crate::settings::ResolvedCredentials;
use anyhow::{anyhow, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const FALLBACK_ASR_MODEL: &str = "paraformer-realtime-v2";
const MAX_QUEUED_AUDIO_BYTES: usize = 2 * 1024 * 1024;
const PCM_CHUNK_BYTES: usize = 3_200;
const RECONNECT_DUPLICATE_WINDOW: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
pub enum AsrEvent {
    Status {
        channel: String,
        state: String,
        model: String,
        message: Option<String>,
    },
    Transcript {
        channel: String,
        text: String,
        is_final: bool,
        item_id: String,
    },
}

fn is_valid_vocab_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.len() >= 7
        && trimmed.to_ascii_lowercase().starts_with("vocab-")
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
}

pub fn build_asr_parameters(model: &str, vocabulary_id: &str) -> Value {
    let name = model.trim().to_ascii_lowercase();
    let clean_vocab = if is_valid_vocab_id(vocabulary_id) {
        vocabulary_id.trim()
    } else {
        ""
    };

    if name.starts_with("fun-asr") {
        return json!({
            "format": "pcm",
            "sample_rate": 16000,
            "language_hints": ["zh", "en"],
            "semantic_punctuation_enabled": false,
            "max_sentence_silence": 340,
            "punctuation_prediction_enabled": true,
            "inverse_text_normalization_enabled": true,
            "heartbeat": true,
        });
    }

    if name.starts_with("paraformer") {
        let mut params = json!({
            "format": "pcm",
            "sample_rate": 16000,
            "semantic_punctuation_enabled": false,
            "max_sentence_silence": 360,
            "multi_threshold_mode_enabled": true,
            "punctuation_prediction_enabled": true,
            "inverse_text_normalization_enabled": true,
            "disfluency_removal_enabled": false,
            "heartbeat": true,
        });
        if name.contains("v2") || name.contains("8k") {
            params["language_hints"] = json!(["zh", "en"]);
        }
        if !clean_vocab.is_empty() && name.contains("v2") {
            params["vocabulary_id"] = json!(clean_vocab);
        }
        return params;
    }

    // Other streaming models (e.g., qwen-audio-3.0-asr-flash-streaming) accept clean common params
    json!({
        "format": "pcm",
        "sample_rate": 16000,
    })
}

/// First-order high-pass filter + adaptive noise-floor-aware speech AGC + tanh soft limiter
/// matching production clarity preprocessing for meeting audio.
pub struct SpeechClarityProcessor {
    prev_in: f64,
    prev_hp: f64,
    gain: f64,
    noise_floor_rms: f64,
}

impl Default for SpeechClarityProcessor {
    fn default() -> Self {
        Self {
            prev_in: 0.0,
            prev_hp: 0.0,
            gain: 1.0,
            noise_floor_rms: 0.0028,
        }
    }
}

impl SpeechClarityProcessor {
    pub fn process_pcm16_mono(&mut self, mono: &[u8]) -> Vec<u8> {
        const TARGET_SPEECH_RMS: f64 = 0.068;
        const MAX_CLARITY_GAIN: f64 = 3.2;
        const SILENCE_FLOOR_RMS: f64 = 0.0025;
        const SILENCE_FLOOR_PEAK: f64 = 0.009;

        let samples = mono.len() / 2;
        if samples < 160 {
            return mono.to_vec();
        }
        let mut filtered = Vec::with_capacity(samples);
        let mut sq_sum = 0.0_f64;
        let mut peak_abs = 0.0_f64;

        for i in 0..samples {
            let x = i16::from_le_bytes([mono[i * 2], mono[i * 2 + 1]]) as f64;
            let hp = x - self.prev_in + 0.988 * self.prev_hp;
            self.prev_in = x;
            self.prev_hp = hp;
            filtered.push(hp);
            sq_sum += hp * hp;
            let a = hp.abs();
            if a > peak_abs {
                peak_abs = a;
            }
        }

        let rms = (sq_sum / samples as f64).sqrt() / 32_768.0;
        let peak = peak_abs / 32_768.0;
        let crest = peak / rms.max(1e-6);

        if rms <= self.noise_floor_rms {
            self.noise_floor_rms = (self.noise_floor_rms * 0.75 + rms * 0.25).max(0.0008);
        } else if rms < 0.0082 && crest < 2.05 {
            self.noise_floor_rms = (self.noise_floor_rms * 0.86 + rms * 0.14).min(0.0075);
        }

        let eff_sil_rms = SILENCE_FLOOR_RMS.max(self.noise_floor_rms * 1.65);
        let eff_sil_peak = SILENCE_FLOOR_PEAK.max(self.noise_floor_rms * 3.1);

        if rms < eff_sil_rms && peak < eff_sil_peak {
            self.gain = self.gain * 0.84 + 1.0 * 0.16;
        } else {
            let mut desired = (TARGET_SPEECH_RMS / rms.max(0.004)).clamp(0.95, MAX_CLARITY_GAIN);
            if peak > 0.01 && peak * desired > 0.88 {
                desired = (0.88 / peak).max(0.75);
            }
            let alpha = if desired < self.gain { 0.52 } else { 0.30 };
            self.gain = self.gain * (1.0 - alpha) + desired * alpha;
            if peak > 0.01 && peak * self.gain > 0.88 {
                self.gain = (0.88 / peak).max(0.75);
            }
        }

        let mut out = Vec::with_capacity(samples * 2);
        for hp in filtered {
            let scaled = hp * self.gain;
            let abs = scaled.abs();
            let limited = if abs <= 26_000.0 {
                scaled.round()
            } else {
                let comp = 26_000.0 + 6_767.0 * ((abs - 26_000.0) / 6_767.0).tanh();
                (scaled.signum() * comp).round()
            };
            let s = limited.clamp(-32_768.0, 32_767.0) as i16;
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }
}

fn normalize_dup_text(s: &str) -> String {
    s.chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_lowercase()
}

fn queue_pcm(queue: &mut VecDeque<Vec<u8>>, queued_bytes: &mut usize, pcm: Vec<u8>) {
    for chunk in pcm.chunks(PCM_CHUNK_BYTES) {
        *queued_bytes += chunk.len();
        queue.push_back(chunk.to_vec());
        while *queued_bytes > MAX_QUEUED_AUDIO_BYTES {
            if let Some(old) = queue.pop_front() {
                *queued_bytes = queued_bytes.saturating_sub(old.len());
            } else {
                break;
            }
        }
    }
}

/// Spawn a persistent, auto-reconnecting duplex DashScope ASR stream for one mono 16kHz PCM16 channel.
pub fn spawn_asr_channel(
    channel: String,
    creds: ResolvedCredentials,
    mut pcm_rx: mpsc::Receiver<Vec<u8>>,
    event_tx: mpsc::Sender<AsrEvent>,
    cancel: CancellationToken,
) {
    tokio::spawn(async move {
        let mut active_model = creds.asr_model.clone();
        let mut using_fallback = false;
        let mut disable_vocab = false;
        let mut attempt = 0u32;
        let mut total_failures = 0u32;
        let mut clarity = SpeechClarityProcessor::default();
        let mut audio_queue: VecDeque<Vec<u8>> = VecDeque::new();
        let mut queued_bytes: usize = 0;
        let mut last_final: Option<(String, Instant)> = None;
        let mut reconnect_dup_candidate: Option<(String, Instant)> = None;

        while !cancel.is_cancelled() {
            let _ = event_tx
                .send(AsrEvent::Status {
                    channel: channel.clone(),
                    state: if total_failures == 0 {
                        "connecting".to_string()
                    } else {
                        "reconnecting".to_string()
                    },
                    model: active_model.clone(),
                    message: None,
                })
                .await;

            let mut req = match creds.asr_url.as_str().into_client_request() {
                Ok(r) => r,
                Err(e) => {
                    let _ = event_tx
                        .send(AsrEvent::Status {
                            channel: channel.clone(),
                            state: "failed".to_string(),
                            model: active_model.clone(),
                            message: Some(format!("ASR 地址无效: {}", e)),
                        })
                        .await;
                    return;
                }
            };
            if let Ok(val) = format!("Bearer {}", creds.asr_api_key).parse() {
                req.headers_mut().insert("Authorization", val);
            }
            if let Ok(val) = "CheatBluff-Native/1.0".parse() {
                req.headers_mut().insert("User-Agent", val);
            }

            let connect_res = tokio::select! {
                _ = cancel.cancelled() => return,
                r = tokio::time::timeout(Duration::from_secs(12), tokio_tungstenite::connect_async(req)) => r,
            };

            let ws_stream = match connect_res {
                Ok(Ok((ws, _))) => ws,
                Ok(Err(e)) => {
                    attempt += 1;
                    total_failures += 1;
                    let msg = e.to_string();
                    let auth_fail = msg.contains("401") || msg.contains("403");
                    let _ = event_tx
                        .send(AsrEvent::Status {
                            channel: channel.clone(),
                            state: if auth_fail { "failed" } else { "reconnecting" }.to_string(),
                            model: active_model.clone(),
                            message: Some(if auth_fail {
                                "语音识别鉴权失败，请检查 API Key。".to_string()
                            } else {
                                format!("语音连接重试中 ({})", attempt)
                            }),
                        })
                        .await;
                    if auth_fail {
                        return;
                    }
                    let delay = Duration::from_millis((500u64 * (1u64 << attempt.min(5))).min(10_000));
                    let sleep = tokio::time::sleep(delay);
                    tokio::pin!(sleep);
                    loop {
                        tokio::select! {
                            _ = cancel.cancelled() => return,
                            _ = &mut sleep => break,
                            maybe_pcm = pcm_rx.recv() => {
                                match maybe_pcm {
                                    Some(pcm) if !pcm.is_empty() => {
                                        let enhanced = clarity.process_pcm16_mono(&pcm);
                                        queue_pcm(&mut audio_queue, &mut queued_bytes, enhanced);
                                    }
                                    Some(_) => {}
                                    None => return,
                                }
                            }
                        }
                    }
                    continue;
                }
                Err(_) => {
                    attempt += 1;
                    total_failures += 1;
                    continue;
                }
            };

            let (mut sink, mut stream) = ws_stream.split();
            let task_id = Uuid::new_v4().to_string();
            let vocab = if disable_vocab {
                ""
            } else {
                creds.asr_vocabulary_id.as_str()
            };
            let run_task = json!({
                "header": {
                    "action": "run-task",
                    "task_id": task_id,
                    "streaming": "duplex"
                },
                "payload": {
                    "task_group": "audio",
                    "task": "asr",
                    "function": "recognition",
                    "model": active_model,
                    "parameters": build_asr_parameters(&active_model, vocab),
                    "input": {}
                }
            });
            if sink
                .send(Message::Text(run_task.to_string().into()))
                .await
                .is_err()
            {
                attempt += 1;
                total_failures += 1;
                continue;
            }

            let mut task_started = false;
            let mut should_fallback = false;
            let mut fatal_auth = false;

            'ws_loop: loop {
                tokio::select! {
                    _ = cancel.cancelled() => {
                        if task_started {
                            let finish = json!({
                                "header": { "action": "finish-task", "task_id": task_id, "streaming": "duplex" },
                                "payload": { "input": {} }
                            });
                            let _ = sink.send(Message::Text(finish.to_string().into())).await;
                        }
                        let _ = sink.close().await;
                        return;
                    }
                    maybe_pcm = pcm_rx.recv() => {
                        match maybe_pcm {
                            Some(pcm) => {
                                if pcm.is_empty() {
                                    continue;
                                }
                                let enhanced = clarity.process_pcm16_mono(&pcm);
                                if task_started {
                                    for chunk in enhanced.chunks(PCM_CHUNK_BYTES) {
                                        if sink.send(Message::Binary(chunk.to_vec().into())).await.is_err() {
                                            break 'ws_loop;
                                        }
                                    }
                                } else {
                                    queue_pcm(&mut audio_queue, &mut queued_bytes, enhanced);
                                }
                            }
                            None => return,
                        }
                    }
                    maybe_msg = stream.next() => {
                        let Some(msg_res) = maybe_msg else {
                            break 'ws_loop;
                        };
                        let Ok(msg) = msg_res else {
                            break 'ws_loop;
                        };
                        match msg {
                            Message::Ping(payload) => {
                                let _ = sink.send(Message::Pong(payload)).await;
                                continue;
                            }
                            Message::Close(_) => break 'ws_loop,
                            Message::Text(txt) => {
                                let Ok(val) = serde_json::from_str::<Value>(&txt) else {
                                    continue;
                                };
                                let ev_name = val.pointer("/header/event").and_then(|v| v.as_str()).unwrap_or("");
                                match ev_name {
                                    "task-started" => {
                                        let was_reconnect = total_failures > 0;
                                        task_started = true;
                                        attempt = 0;
                                        total_failures = 0;
                                        reconnect_dup_candidate = if was_reconnect {
                                            last_final.clone()
                                        } else {
                                            None
                                        };
                                        let _ = event_tx.send(AsrEvent::Status {
                                            channel: channel.clone(),
                                            state: "ready".to_string(),
                                            model: active_model.clone(),
                                            message: None,
                                        }).await;
                                        while let Some(chunk) = audio_queue.pop_front() {
                                            queued_bytes = queued_bytes.saturating_sub(chunk.len());
                                            if sink.send(Message::Binary(chunk.into())).await.is_err() {
                                                break 'ws_loop;
                                            }
                                        }
                                    }
                                    "result-generated" => {
                                        if let Some((text, is_final, item_id)) = parse_dashscope_transcript(&val, &task_id) {
                                            let norm = normalize_dup_text(&text);
                                            if let Some((prev_norm, prev_at)) = reconnect_dup_candidate.clone() {
                                                if !is_final {
                                                    continue;
                                                }
                                                reconnect_dup_candidate = None;
                                                if norm == prev_norm && prev_at.elapsed() <= RECONNECT_DUPLICATE_WINDOW {
                                                    continue;
                                                }
                                            }
                                            if is_final {
                                                last_final = Some((norm, Instant::now()));
                                            }
                                            let _ = event_tx.send(AsrEvent::Transcript {
                                                channel: channel.clone(),
                                                text,
                                                is_final,
                                                item_id,
                                            }).await;
                                        }
                                    }
                                    "task-failed" => {
                                        let code = val.pointer("/header/error_code").and_then(|v| v.as_str()).unwrap_or("");
                                        let msg = val.pointer("/header/error_message").and_then(|v| v.as_str()).unwrap_or("ASR 任务失败");
                                        let combined = format!("{} {}", code, msg).to_ascii_lowercase();
                                        if !disable_vocab && !creds.asr_vocabulary_id.is_empty() && (combined.contains("vocab") || combined.contains("customiz")) {
                                            disable_vocab = true;
                                            break 'ws_loop;
                                        }
                                        if combined.contains("invalidapikey")
                                            || combined.contains("invalid_api_key")
                                            || combined.contains("unauthorized")
                                            || combined.contains("forbidden")
                                            || combined.contains("authentication")
                                        {
                                            fatal_auth = true;
                                            let _ = event_tx.send(AsrEvent::Status {
                                                channel: channel.clone(),
                                                state: "failed".to_string(),
                                                model: active_model.clone(),
                                                message: Some(msg.to_string()),
                                            }).await;
                                        } else if !using_fallback && active_model != FALLBACK_ASR_MODEL {
                                            should_fallback = true;
                                            let _ = event_tx.send(AsrEvent::Status {
                                                channel: channel.clone(),
                                                state: "reconnecting".to_string(),
                                                model: FALLBACK_ASR_MODEL.to_string(),
                                                message: Some(format!("{} 不可用，已切换备用语音模型 {}", active_model, FALLBACK_ASR_MODEL)),
                                            }).await;
                                        } else {
                                            let _ = event_tx.send(AsrEvent::Status {
                                                channel: channel.clone(),
                                                state: "reconnecting".to_string(),
                                                model: active_model.clone(),
                                                message: Some(format!("语音任务重连中：{}", msg)),
                                            }).await;
                                        }
                                        break 'ws_loop;
                                    }
                                    "task-finished" => break 'ws_loop,
                                    _ => {}
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }

            if fatal_auth {
                return;
            }
            if should_fallback {
                using_fallback = true;
                active_model = FALLBACK_ASR_MODEL.to_string();
                attempt = 0;
                total_failures += 1;
                continue;
            }
            attempt += 1;
            total_failures += 1;
            let delay = Duration::from_millis((500u64 * (1u64 << attempt.min(5))).min(10_000));
            tokio::select! {
                _ = cancel.cancelled() => return,
                _ = tokio::time::sleep(delay) => {}
            }
        }
    });
}

pub fn parse_dashscope_transcript(val: &Value, task_id: &str) -> Option<(String, bool, String)> {
    let sentence = val.pointer("/payload/output/sentence")?;
    if sentence.get("heartbeat").and_then(|v| v.as_bool()) == Some(true) {
        return None;
    }
    let text = sentence
        .get("text")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return None;
    }
    // IMPORTANT: DashScope Paraformer/FunASR partial frames ALSO populate `end_time > 0`
    // while `sentence_end` is `false`. Only `sentence_end == true` marks a finalized utterance!
    let is_final = sentence
        .get("sentence_end")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let seg_id = sentence
        .get("sentence_id")
        .map(|v| v.to_string().trim_matches('"').to_string())
        .filter(|s| !s.is_empty() && s != "null")
        .unwrap_or_else(|| {
            sentence
                .get("begin_time")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "0".to_string())
        });
    let item_id = format!("asr-{}-{}", task_id, seg_id);
    Some((text, is_final, item_id))
}

/// Live connectivity probe for Settings 4-way test.
pub async fn test_asr_connection(creds: &ResolvedCredentials) -> Result<String> {
    let mut req = creds
        .asr_url
        .as_str()
        .into_client_request()
        .map_err(|e| anyhow!("ASR 地址无效: {}", e))?;
    req.headers_mut()
        .insert("Authorization", format!("Bearer {}", creds.asr_api_key).parse()?);

    let (ws, _) = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(req),
    )
    .await
    .map_err(|_| anyhow!("实时语音连接超时"))?
    .map_err(|e| anyhow!("实时语音握手失败: {}", e))?;

    let (mut sink, mut stream) = ws.split();
    let task_id = Uuid::new_v4().to_string();
    let run_task = json!({
        "header": { "action": "run-task", "task_id": task_id, "streaming": "duplex" },
        "payload": {
            "task_group": "audio",
            "task": "asr",
            "function": "recognition",
            "model": creds.asr_model,
            "parameters": build_asr_parameters(&creds.asr_model, &creds.asr_vocabulary_id),
            "input": {}
        }
    });
    sink.send(Message::Text(run_task.to_string().into())).await?;

    let deadline = tokio::time::sleep(Duration::from_secs(8));
    tokio::pin!(deadline);

    loop {
        tokio::select! {
            _ = &mut deadline => return Err(anyhow!("等待 ASR task-started 超时")),
            msg = stream.next() => {
                match msg {
                    Some(Ok(Message::Ping(p))) => {
                        let _ = sink.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Text(txt))) => {
                        if let Ok(val) = serde_json::from_str::<Value>(&txt) {
                            match val.pointer("/header/event").and_then(|v| v.as_str()).unwrap_or("") {
                                "task-started" => {
                                    let _ = sink.close().await;
                                    return Ok(format!("{} 就绪", creds.asr_model));
                                }
                                "task-failed" => {
                                    let err = val.pointer("/header/error_message").and_then(|v| v.as_str()).unwrap_or("任务拒绝");
                                    return Err(anyhow!("ASR 拒绝: {}", err));
                                }
                                _ => {}
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => return Err(anyhow!("ASR 连接提前关闭")),
                    Some(Err(e)) => return Err(anyhow!("ASR 读取失败: {}", e)),
                    _ => {}
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paraformer_params_disable_semantic_punctuation_and_enable_heartbeat() {
        let p = build_asr_parameters("paraformer-realtime-v2", "vocab-tech-01");
        assert_eq!(p["semantic_punctuation_enabled"], json!(false));
        assert_eq!(p["max_sentence_silence"], json!(360));
        assert_eq!(p["multi_threshold_mode_enabled"], json!(true));
        assert_eq!(p["heartbeat"], json!(true));
        assert_eq!(p["language_hints"], json!(["zh", "en"]));
        assert_eq!(p["vocabulary_id"], json!("vocab-tech-01"));

        let qwen = build_asr_parameters("qwen-audio-3.0-asr-flash-streaming", "vocab-tech-01");
        assert!(qwen.get("language_hints").is_none());
        assert!(qwen.get("vocabulary_id").is_none());
    }

    #[test]
    fn partial_result_with_nonzero_end_time_is_not_final_and_heartbeats_are_ignored() {
        let partial = json!({
            "header": { "event": "result-generated" },
            "payload": { "output": { "sentence": {
                "text": "请讲一下缓存",
                "sentence_id": 7,
                "sentence_end": false,
                "begin_time": 100,
                "end_time": 620
            }}}
        });
        let (text, is_final, item_id) = parse_dashscope_transcript(&partial, "t1").unwrap();
        assert_eq!(text, "请讲一下缓存");
        assert!(!is_final, "partial frame with end_time > 0 must NOT be final");
        assert_eq!(item_id, "asr-t1-7");

        let hb = json!({
            "header": { "event": "result-generated" },
            "payload": { "output": { "sentence": {
                "text": "stale",
                "heartbeat": true,
                "sentence_end": false
            }}}
        });
        assert!(parse_dashscope_transcript(&hb, "t1").is_none());
    }

    #[tokio::test]
    async fn mock_ws_asr_handles_ping_buffers_audio_and_distinguishes_partial_vs_final() {
        use tokio::net::TcpListener;
        use tokio_tungstenite::accept_async;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut ws = accept_async(tcp).await.unwrap();
            // Receive run-task
            let run_msg = ws.next().await.unwrap().unwrap();
            let parsed: Value = serde_json::from_str(run_msg.to_text().unwrap()).unwrap();
            assert_eq!(parsed["header"]["action"], "run-task");
            assert_eq!(parsed["payload"]["parameters"]["semantic_punctuation_enabled"], false);
            assert_eq!(parsed["payload"]["parameters"]["heartbeat"], true);

            // Send Ping before task-started to prove Ping frames do not break handshake
            ws.send(Message::Ping(vec![1, 2, 3].into())).await.unwrap();
            ws.send(Message::Text(json!({ "header": { "event": "task-started" }, "payload": {} }).to_string().into()))
                .await
                .unwrap();

            // Wait until binary PCM chunk arrives (buffered while connecting!)
            let mut saw_binary = false;
            while let Some(Ok(m)) = ws.next().await {
                if let Message::Binary(b) = m {
                    if !b.is_empty() {
                        saw_binary = true;
                        break;
                    }
                }
            }
            assert!(saw_binary);

            // Emit partial with end_time > 0, then final
            ws.send(Message::Text(json!({
                "header": { "event": "result-generated" },
                "payload": { "output": { "sentence": { "text": "Redis 缓存", "sentence_id": 1, "sentence_end": false, "end_time": 400 } } }
            }).to_string().into())).await.unwrap();
            ws.send(Message::Text(json!({
                "header": { "event": "result-generated" },
                "payload": { "output": { "sentence": { "text": "Redis 缓存穿透怎么解决？", "sentence_id": 1, "sentence_end": true, "end_time": 900 } } }
            }).to_string().into())).await.unwrap();

            tokio::time::sleep(Duration::from_millis(100)).await;
        });

        let creds = ResolvedCredentials {
            api_key: "test-key".to_string(),
            asr_api_key: "test-key".to_string(),
            base_url: "https://api.example.invalid/v1".to_string(),
            text_model: "demo".to_string(),
            fast_text_model: String::new(),
            vision_model: "demo".to_string(),
            embedding_model: "demo".to_string(),
            asr_model: "paraformer-realtime-v2".to_string(),
            asr_url: format!("ws://{}", addr),
            asr_vocabulary_id: String::new(),
            max_answer_tokens: 512,
            auto_answer_cooldown_ms: 280,
            interviewer_only_audio: true,
        };

        let (pcm_tx, pcm_rx) = mpsc::channel(8);
        let (ev_tx, mut ev_rx) = mpsc::channel(16);
        let cancel = CancellationToken::new();

        // Push audio immediately (before task-started) to verify buffering + flush
        pcm_tx.send(vec![0x10u8; 640]).await.unwrap();
        spawn_asr_channel("right".to_string(), creds, pcm_rx, ev_tx, cancel.clone());

        let mut transcripts = Vec::new();
        let timeout = tokio::time::sleep(Duration::from_secs(4));
        tokio::pin!(timeout);
        while transcripts.len() < 2 {
            tokio::select! {
                _ = &mut timeout => panic!("timed out waiting for transcripts"),
                Some(ev) = ev_rx.recv() => {
                    if let AsrEvent::Transcript { text, is_final, .. } = ev {
                        transcripts.push((text, is_final));
                    }
                }
            }
        }
        cancel.cancel();
        let _ = server.await;
        assert_eq!(transcripts[0], ("Redis 缓存".to_string(), false));
        assert_eq!(transcripts[1], ("Redis 缓存穿透怎么解决？".to_string(), true));
    }
}
