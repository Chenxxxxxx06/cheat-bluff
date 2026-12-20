//! Async OpenAI-compatible Chat Completions (SSE streaming + real-time `<think>` filter +
//! DashScope `enable_thinking: false` + multimodal Vision + fast-model fallback + cancellation)
//! and Embeddings client.

use crate::settings::ResolvedCredentials;
use anyhow::{anyhow, bail, Result};
use futures_util::StreamExt;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct VisionImage {
    pub mime_type: String,
    pub base64_data: String,
}

#[derive(Debug, Clone)]
pub struct CompletionRequest {
    pub messages: Vec<ChatMessage>,
    pub image: Option<VisionImage>,
    pub use_fast_model: bool,
    pub max_tokens: Option<u32>,
    pub temperature: f32,
}

/// Real-time streaming `<think>...</think>` tag filter (strips model chain-of-thought blocks
/// before they ever reach the user's overlay).
#[derive(Default)]
pub struct ThinkTagFilter {
    decided: bool,
    inside_think: bool,
    carry: String,
}

impl ThinkTagFilter {
    pub fn push(&mut self, chunk: &str) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        const OPEN: &str = "<think>";
        const CLOSE: &str = "</think>";

        if !self.decided && !self.inside_think {
            self.carry.push_str(chunk);
            let trimmed = self.carry.trim_start();
            if trimmed.is_empty() {
                return String::new();
            }
            let lower = trimmed.to_ascii_lowercase();
            if OPEN.starts_with(&lower) && lower.len() < OPEN.len() {
                return String::new();
            }
            if lower.starts_with(OPEN) {
                self.decided = true;
                self.inside_think = true;
                self.carry = trimmed[OPEN.len()..].to_string();
            } else {
                self.decided = true;
                return std::mem::take(&mut self.carry);
            }
        } else if self.inside_think {
            self.carry.push_str(chunk);
        } else {
            return chunk.to_string();
        }

        if self.inside_think {
            let lower = self.carry.to_ascii_lowercase();
            if let Some(pos) = lower.find(CLOSE) {
                self.inside_think = false;
                let after = self.carry[pos + CLOSE.len()..].trim_start().to_string();
                self.carry.clear();
                return after;
            }
            if self.carry.len() > CLOSE.len() * 2 {
                // Keep only trailing suffix that could start </think>
                let keep = CLOSE.len();
                let split = self.carry.len() - keep;
                // Find char boundary
                let mut b = split;
                while b < self.carry.len() && !self.carry.is_char_boundary(b) {
                    b += 1;
                }
                self.carry.drain(..b);
            }
            return String::new();
        }
        String::new()
    }

    pub fn flush(&mut self) -> String {
        if self.inside_think {
            self.carry.clear();
            String::new()
        } else {
            std::mem::take(&mut self.carry)
        }
    }
}

#[derive(Clone)]
pub struct AiClient {
    http: Client,
}

impl Default for AiClient {
    fn default() -> Self {
        Self::new()
    }
}

impl AiClient {
    pub fn new() -> Self {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(12))
            .timeout(Duration::from_secs(90))
            .build()
            .expect("reqwest client build");
        Self { http }
    }

    pub async fn complete_stream<F>(
        &self,
        creds: &ResolvedCredentials,
        req: CompletionRequest,
        cancel: CancellationToken,
        mut on_delta: F,
    ) -> Result<String>
    where
        F: FnMut(&str) + Send,
    {
        let use_fast = req.image.is_none()
            && req.use_fast_model
            && !creds.fast_text_model.trim().is_empty()
            && creds.fast_text_model != creds.text_model;

        let primary_model = if req.image.is_some() {
            creds.vision_model.clone()
        } else if use_fast {
            creds.fast_text_model.clone()
        } else {
            creds.text_model.clone()
        };

        let mut emitted_any = false;
        let first = self
            .execute_stream(creds, &primary_model, &req, cancel.clone(), &mut |delta| {
                emitted_any = true;
                on_delta(delta);
            })
            .await;
        match first {
            Ok(text) => Ok(text),
            Err(err) if use_fast && !emitted_any && !cancel.is_cancelled() => {
                // Automatic fallback from fastTextModel to primary textModel only if no partial text was emitted
                tracing::warn!(
                    "fast model {} failed before first token ({}), falling back to {}",
                    primary_model,
                    err,
                    creds.text_model
                );
                self.execute_stream(creds, &creds.text_model, &req, cancel, &mut on_delta)
                    .await
            }
            Err(err) => Err(err),
        }
    }

    async fn execute_stream<F>(
        &self,
        creds: &ResolvedCredentials,
        model: &str,
        req: &CompletionRequest,
        cancel: CancellationToken,
        on_delta: &mut F,
    ) -> Result<String>
    where
        F: FnMut(&str) + Send,
    {
        let url = format!("{}/chat/completions", creds.base_url.trim_end_matches('/'));
        let messages_json = build_messages_json(&req.messages, req.image.as_ref());
        let resolved_max = req.max_tokens.unwrap_or(creds.max_answer_tokens);
        let is_dashscope = creds.base_url.to_ascii_lowercase().contains("aliyuncs.com");
        let is_qwen = model.to_ascii_lowercase().starts_with("qwen");

        let mut body = json!({
            "model": model,
            "messages": messages_json,
            "stream": true,
            "temperature": req.temperature,
        });
        if resolved_max > 0 {
            let lower = model.to_ascii_lowercase();
            if lower.starts_with("o1")
                || lower.starts_with("o3")
                || lower.starts_with("o4")
                || lower.starts_with("gpt-5")
            {
                body["max_completion_tokens"] = json!(resolved_max);
            } else {
                body["max_tokens"] = json!(resolved_max);
            }
        }
        if is_dashscope && is_qwen && req.image.is_none() {
            body["enable_thinking"] = json!(false);
        }

        let resp = tokio::select! {
            _ = cancel.cancelled() => bail!("cancelled"),
            r = self.http
                .post(&url)
                .bearer_auth(&creds.api_key)
                .header("Accept", "text/event-stream")
                .json(&body)
                .send() => r.map_err(|e| anyhow!("AI 请求连接失败: {}", e))?,
        };

        let status = resp.status();
        if !status.is_success() {
            let err_body = resp.text().await.unwrap_or_default();
            let brief: String = err_body.chars().take(240).collect();
            bail!("AI 接口返回 HTTP {}：{}", status.as_u16(), brief);
        }

        let mut stream = resp.bytes_stream();
        // Buffer raw bytes and decode line-by-line so multi-byte UTF-8 sequences split across
        // TCP/TLS chunks are NEVER corrupted into U+FFFD replacement characters.
        let mut raw_buf: Vec<u8> = Vec::with_capacity(4096);
        let mut filter = ThinkTagFilter::default();
        let mut full = String::new();

        'stream: loop {
            let next_chunk = tokio::select! {
                _ = cancel.cancelled() => bail!("cancelled"),
                c = stream.next() => c,
            };
            let Some(chunk_res) = next_chunk else {
                break;
            };
            let chunk = chunk_res.map_err(|e| anyhow!("流式读取中断: {}", e))?;
            raw_buf.extend_from_slice(&chunk);

            while let Some(nl) = raw_buf.iter().position(|&b| b == b'\n') {
                let line_bytes: Vec<u8> = raw_buf.drain(..=nl).collect();
                let line = String::from_utf8_lossy(&line_bytes);
                let line = line.trim();
                if line.is_empty() || line.starts_with(':') {
                    continue;
                }
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let data = data.trim();
                if data == "[DONE]" {
                    break 'stream;
                }
                if let Ok(parsed) = serde_json::from_str::<Value>(data) {
                    if let Some(delta) = parsed
                        .pointer("/choices/0/delta/content")
                        .and_then(|v| v.as_str())
                    {
                        let visible = filter.push(delta);
                        if !visible.is_empty() {
                            full.push_str(&visible);
                            on_delta(&visible);
                        }
                    }
                }
            }
        }
        // Handle any trailing SSE line not terminated by '\n'
        if !raw_buf.is_empty() {
            let line = String::from_utf8_lossy(&raw_buf);
            let line = line.trim();
            if let Some(data) = line.strip_prefix("data:") {
                let data = data.trim();
                if data != "[DONE]" {
                    if let Ok(parsed) = serde_json::from_str::<Value>(data) {
                        if let Some(delta) = parsed
                            .pointer("/choices/0/delta/content")
                            .and_then(|v| v.as_str())
                        {
                            let visible = filter.push(delta);
                            if !visible.is_empty() {
                                full.push_str(&visible);
                                on_delta(&visible);
                            }
                        }
                    }
                }
            }
        }
        let tail = filter.flush();
        if !tail.is_empty() {
            full.push_str(&tail);
            on_delta(&tail);
        }
        Ok(full)
    }

    pub async fn complete_once(
        &self,
        creds: &ResolvedCredentials,
        req: CompletionRequest,
        cancel: CancellationToken,
    ) -> Result<String> {
        self.complete_stream(creds, req, cancel, |_| {}).await
    }

    /// Bounded-timeout embedding batch (1..=10 texts).
    pub async fn embed(
        &self,
        creds: &ResolvedCredentials,
        texts: &[String],
        timeout_ms: u64,
    ) -> Result<Vec<Vec<f32>>> {
        if texts.is_empty() || texts.len() > 10 {
            bail!("单次 Embedding 请求必须包含 1–10 段文本。");
        }
        let url = format!("{}/embeddings", creds.base_url.trim_end_matches('/'));
        let input: Vec<String> = texts
            .iter()
            .map(|t| t.chars().take(12_000).collect())
            .collect();
        let body = json!({
            "model": creds.embedding_model,
            "input": input,
            "encoding_format": "float",
        });

        let resp = tokio::time::timeout(
            Duration::from_millis(timeout_ms.max(100)),
            self.http
                .post(&url)
                .bearer_auth(&creds.api_key)
                .json(&body)
                .send(),
        )
        .await
        .map_err(|_| anyhow!("Embedding 请求超时"))?
        .map_err(|e| anyhow!("Embedding 连接失败: {}", e))?;

        if !resp.status().is_success() {
            bail!("Embedding 接口返回 HTTP {}", resp.status().as_u16());
        }
        let parsed: Value = resp.json().await?;
        let mut items: Vec<(usize, Vec<f32>)> = parsed
            .get("data")
            .and_then(|v| v.as_array())
            .ok_or_else(|| anyhow!("Embedding 响应缺少 data"))?
            .iter()
            .filter_map(|item| {
                let idx = item.get("index").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let vec: Vec<f32> = item
                    .get("embedding")
                    .and_then(|v| v.as_array())?
                    .iter()
                    .filter_map(|n| n.as_f64().map(|f| f as f32))
                    .collect();
                Some((idx, vec))
            })
            .collect();
        items.sort_by_key(|(i, _)| *i);
        let vectors: Vec<Vec<f32>> = items.into_iter().map(|(_, v)| v).collect();
        if vectors.len() != texts.len() || vectors.iter().any(|v| v.len() < 2) {
            bail!("Embedding 服务返回了无效向量。");
        }
        Ok(vectors)
    }

    pub async fn test_chat(&self, creds: &ResolvedCredentials) -> Result<String> {
        self.complete_once(
            creds,
            CompletionRequest {
                messages: vec![
                    ChatMessage {
                        role: "system".to_string(),
                        content: "Connection test. Reply briefly.".to_string(),
                    },
                    ChatMessage {
                        role: "user".to_string(),
                        content: "请只回复：连接成功".to_string(),
                    },
                ],
                image: None,
                use_fast_model: false,
                max_tokens: Some(16),
                temperature: 0.0,
            },
            CancellationToken::new(),
        )
        .await
    }

    pub async fn test_vision(&self, creds: &ResolvedCredentials) -> Result<String> {
        // Tiny 1x1 white PNG
        const TINY_PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAADElEQVQI12P4//8/AAX+Av7czFnnAAAAAElFTkSuQmCC";
        self.complete_once(
            creds,
            CompletionRequest {
                messages: vec![
                    ChatMessage {
                        role: "system".to_string(),
                        content: "Connection test. Reply briefly.".to_string(),
                    },
                    ChatMessage {
                        role: "user".to_string(),
                        content: "请只回复：视觉连接成功".to_string(),
                    },
                ],
                image: Some(VisionImage {
                    mime_type: "image/png".to_string(),
                    base64_data: TINY_PNG.to_string(),
                }),
                use_fast_model: false,
                max_tokens: Some(24),
                temperature: 0.0,
            },
            CancellationToken::new(),
        )
        .await
    }
}

fn build_messages_json(messages: &[ChatMessage], image: Option<&VisionImage>) -> Value {
    let mut arr = Vec::with_capacity(messages.len());
    let last_user_idx = messages.iter().rposition(|m| m.role == "user");
    for (idx, msg) in messages.iter().enumerate() {
        if Some(idx) == last_user_idx {
            if let Some(img) = image {
                arr.push(json!({
                    "role": msg.role,
                    "content": [
                        { "type": "text", "text": msg.content },
                        {
                            "type": "image_url",
                            "image_url": {
                                "url": format!("data:{};base64,{}", img.mime_type, img.base64_data)
                            }
                        }
                    ]
                }));
                continue;
            }
        }
        arr.push(json!({
            "role": msg.role,
            "content": msg.content,
        }));
    }
    Value::Array(arr)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn think_tag_filter_strips_streaming_thought_blocks() {
        let mut f = ThinkTagFilter::default();
        let mut out = String::new();
        for piece in ["<thi", "nk>hidden reasoning", " steps</th", "ink>\n\n直接结论在这。"] {
            out.push_str(&f.push(piece));
        }
        out.push_str(&f.flush());
        assert_eq!(out, "直接结论在这。");
    }

    #[test]
    fn think_tag_filter_passes_normal_text_without_delay() {
        let mut f = ThinkTagFilter::default();
        assert_eq!(f.push("直白点说"), "直白点说");
        assert_eq!(f.push("就是这样"), "就是这样");
    }

    #[tokio::test]
    async fn sse_stream_preserves_split_multibyte_utf8_and_exits_on_done() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        // Mock SSE server that splits a 3-byte Chinese UTF-8 character across TCP writes
        // AND keeps the socket open after sending `data: [DONE]` to verify immediate exit!
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req_buf = [0u8; 2048];
            let _ = sock.read(&mut req_buf).await;

            let headers = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: keep-alive\r\n\r\n";
            sock.write_all(headers.as_bytes()).await.unwrap();

            let line1 = "data: {\"choices\":[{\"delta\":{\"content\":\"<think>内部思考</think>直白点说，缓存穿透就是查库里根本不存在的key。\"}}]}\n\n";
            let b = line1.as_bytes();
            // Deliberately split inside a 3-byte Chinese character!
            let split_idx = line1.find("缓存").unwrap() + 1;
            sock.write_all(&b[..split_idx]).await.unwrap();
            sock.flush().await.unwrap();
            tokio::time::sleep(Duration::from_millis(15)).await;
            sock.write_all(&b[split_idx..]).await.unwrap();
            sock.write_all(b"data: [DONE]\n\n").await.unwrap();
            sock.flush().await.unwrap();
            // Keep connection alive for 5 seconds to prove client breaks immediately on [DONE]
            tokio::time::sleep(Duration::from_secs(5)).await;
        });

        let client = AiClient::new();
        let creds = ResolvedCredentials {
            api_key: "test-key".to_string(),
            asr_api_key: "test-key".to_string(),
            base_url: format!("http://{}", addr),
            text_model: "demo-model".to_string(),
            fast_text_model: String::new(),
            vision_model: "demo-vision".to_string(),
            embedding_model: "demo-emb".to_string(),
            asr_model: "demo-asr".to_string(),
            asr_url: "wss://speech.example.invalid/inference".to_string(),
            asr_vocabulary_id: String::new(),
            max_answer_tokens: 512,
            auto_answer_cooldown_ms: 280,
            interviewer_only_audio: true,
        };
        let mut chunks = Vec::new();
        let started = std::time::Instant::now();
        let out = client
            .complete_stream(
                &creds,
                CompletionRequest {
                    messages: vec![ChatMessage {
                        role: "user".to_string(),
                        content: "hi".to_string(),
                    }],
                    image: None,
                    use_fast_model: false,
                    max_tokens: Some(128),
                    temperature: 0.0,
                },
                CancellationToken::new(),
                |d| chunks.push(d.to_string()),
            )
            .await
            .unwrap();

        assert!(started.elapsed() < Duration::from_secs(2), "should exit immediately on [DONE]");
        assert!(!out.contains('\u{FFFD}'), "UTF-8 corruption detected: {}", out);
        assert_eq!(out, "直白点说，缓存穿透就是查库里根本不存在的key。");
        server.abort();
    }
}
