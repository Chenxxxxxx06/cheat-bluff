//! Study Coach: JD coverage readiness analyzer, structured oral memory cues,
//! and post-interview review digest.

use crate::store::{InterviewRecord, PersonalCard};
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

static TECH_TOKEN_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)\b(?:Python|Java|C\+\+|Golang|Go|Rust|TypeScript|JavaScript|SQL|MySQL|PostgreSQL|Redis|Kafka|Docker|Kubernetes|Linux|Git|PyTorch|TensorFlow|Transformer|Attention|LLM|Agent|RAG|BM25|Embedding|Rerank|LoRA|QLoRA|SFT|RLHF|PPO|DPO|GRPO|VLA|Diffusion|ROS|FastAPI|React|Node\.js|gRPC|WebSocket|TCP|HTTP|HTTPS|MVCC)\b|(?:大模型|多智能体|智能体|具身智能|强化学习|微调|向量检索|混合检索|知识库|分布式|高并发|缓存|微服务|数据结构|算法|操作系统|计算机网络|数据库|多模态|视频理解|异常检测|代码生成|提示词|上下文工程)").unwrap()
});

const FUNDAMENTAL_DRILLS: &[(&str, &str)] = &[
    ("transformer|attention|大模型|llm|多模态", "Transformer 的 Self-Attention 为什么要除以根号 d_k？KV Cache 又是怎么省算力的？"),
    ("rag|向量|检索|bm25|知识库|embedding", "RAG 系统里为什么要做 BM25 加向量的混合检索？Rerank 精排解决什么痛点？"),
    ("agent|智能体|多智能体", "多智能体（Multi-Agent）协作时如何防止错误累积与幻觉放大？"),
    ("lora|sft|微调|rlhf|ppo|dpo|grpo|强化学习", "LoRA 微调的核心低秩分解原理是什么？相比全量微调有哪些取舍？"),
    ("redis|缓存|高并发", "Redis 缓存穿透、缓存击穿和缓存雪崩分别怎么理解，工程上怎么防？"),
    ("mysql|sql|数据库|postgresql|mvcc", "MySQL InnoDB 的 MVCC 是如何配合 ReadView 解决不可重复读的？"),
    ("linux|操作系统|c\\+\\+|python|go|并发", "操作系统中进程、线程和协程的核心区别是什么？上下文切换开销差在哪里？"),
    ("tcp|http|https|网络|websocket|grpc", "TCP 三次握手与四次挥手的核心原因是什么？主动关闭方为什么要等 2MSL？"),
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyCues {
    pub thesis: String,
    pub anchors: Vec<String>,
    pub metrics: Vec<String>,
    pub boundaries: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrillItem {
    pub kind: String,
    pub label: String,
    pub question: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JdReadinessReport {
    pub coverage_ratio: u32,
    pub jd_terms_count: usize,
    pub matched_terms: Vec<String>,
    pub uncovered_terms: Vec<String>,
    pub drills: Vec<DrillItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterviewReviewDigest {
    pub question_count: usize,
    pub my_spoken_count: usize,
    pub answer_count: usize,
    pub questions: Vec<String>,
}

pub fn build_study_cues(card: &PersonalCard) -> StudyCues {
    let base = card
        .spoken_answers
        .as_ref()
        .and_then(|sa| sa.pick("standard"))
        .unwrap_or(&card.summary)
        .trim();
    let sentences: Vec<&str> = base
        .split(|c| matches!(c, '。' | '！' | '？' | '!' | '?' | '\n'))
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .collect();
    let thesis = sentences
        .first()
        .map(|s| s.to_string())
        .unwrap_or_else(|| card.title.clone());

    let mut anchors = Vec::new();
    for tag in card.tags.iter().take(2) {
        if !tag.trim().is_empty() && !anchors.contains(tag) {
            anchors.push(tag.trim().to_string());
        }
    }
    for s in sentences.iter().skip(1) {
        let clause = s
            .split(|c| matches!(c, '，' | ',' | '；' | ';' | '：' | ':'))
            .next()
            .unwrap_or("")
            .trim();
        let len = clause.chars().count();
        if (4..=24).contains(&len) && !anchors.iter().any(|a| a == clause) {
            anchors.push(clause.to_string());
            if anchors.len() >= 4 {
                break;
            }
        }
    }

    static METRIC_RE: Lazy<Regex> = Lazy::new(|| {
        Regex::new(r"\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?\s*(?:ms|s|倍|维|条|篇|轮|层|GB|MB|k|K)\b").unwrap()
    });
    let mut metrics = Vec::new();
    for m in METRIC_RE.find_iter(base) {
        let s = m.as_str().to_string();
        if !metrics.contains(&s) {
            metrics.push(s);
            if metrics.len() >= 6 {
                break;
            }
        }
    }

    StudyCues {
        thesis,
        anchors,
        metrics,
        boundaries: card.uncertainties.iter().take(2).cloned().collect(),
    }
}

pub fn analyze_jd_readiness(cards: &[&PersonalCard], jd_text: &str) -> JdReadinessReport {
    let mut seen = HashSet::new();
    let mut jd_terms = Vec::new();
    for m in TECH_TOKEN_RE.find_iter(jd_text) {
        let tok = m.as_str().trim();
        if seen.insert(tok.to_ascii_lowercase()) {
            jd_terms.push(tok.to_string());
            if jd_terms.len() >= 24 {
                break;
            }
        }
    }

    let haystacks: Vec<(&PersonalCard, String)> = cards
        .iter()
        .map(|c| {
            let h = format!(
                "{} {} {} {} {}",
                c.title,
                c.question,
                c.summary,
                c.tags.join(" "),
                c.aliases.join(" ")
            )
            .to_ascii_lowercase();
            (*c, h)
        })
        .collect();

    let mut matched = Vec::new();
    let mut uncovered = Vec::new();
    for term in &jd_terms {
        let needle = term.to_ascii_lowercase();
        if haystacks.iter().any(|(_, h)| h.contains(&needle)) {
            matched.push(term.clone());
        } else {
            uncovered.push(term.clone());
        }
    }

    let mut proj_scores: HashMap<String, (usize, Vec<String>)> = HashMap::new();
    for (card, hay) in &haystacks {
        let proj = card.project.clone().unwrap_or_else(|| "综合".to_string());
        if proj == "profile" {
            continue;
        }
        let score: usize = jd_terms
            .iter()
            .filter(|t| hay.contains(&t.to_ascii_lowercase()))
            .count();
        if score > 0 || jd_terms.is_empty() {
            let entry = proj_scores.entry(proj).or_insert((0, Vec::new()));
            entry.0 += score.max(1);
            if !card.question.is_empty()
                && entry.1.len() < 2
                && !entry.1.contains(&card.question)
            {
                entry.1.push(card.question.clone());
            }
        }
    }
    let mut ranked_proj: Vec<_> = proj_scores.into_iter().collect();
    ranked_proj.sort_by(|a, b| b.1 .0.cmp(&a.1 .0));

    let mut drills = Vec::new();
    for (proj, (_, qs)) in ranked_proj.into_iter().take(3) {
        for q in qs {
            drills.push(DrillItem {
                kind: "项目深挖".to_string(),
                label: proj.clone(),
                question: q,
            });
            if drills.len() >= 3 {
                break;
            }
        }
        if drills.len() >= 3 {
            break;
        }
    }

    let lower_jd = jd_text.to_ascii_lowercase();
    for (pat, q) in FUNDAMENTAL_DRILLS {
        if let Ok(re) = Regex::new(pat) {
            if re.is_match(&lower_jd) {
                drills.push(DrillItem {
                    kind: "基础原理".to_string(),
                    label: "高频必考".to_string(),
                    question: (*q).to_string(),
                });
                if drills.len() >= 6 {
                    break;
                }
            }
        }
    }
    if drills.len() < 3 {
        drills.push(DrillItem {
            kind: "基础原理".to_string(),
            label: "通用必考".to_string(),
            question: FUNDAMENTAL_DRILLS[0].1.to_string(),
        });
        drills.push(DrillItem {
            kind: "基础原理".to_string(),
            label: "通用必考".to_string(),
            question: FUNDAMENTAL_DRILLS[4].1.to_string(),
        });
    }

    let coverage_ratio = if jd_terms.is_empty() {
        100
    } else {
        ((matched.len() as f64 / jd_terms.len() as f64) * 100.0).round() as u32
    };

    JdReadinessReport {
        coverage_ratio,
        jd_terms_count: jd_terms.len(),
        matched_terms: matched,
        uncovered_terms: uncovered,
        drills,
    }
}

pub fn build_review_digest(record: &InterviewRecord) -> InterviewReviewDigest {
    let mut seen = HashSet::new();
    let mut questions = Vec::new();
    for t in &record.transcripts {
        if t.source == "media" && t.is_final && t.content.trim().chars().count() >= 4 {
            let c = t.content.trim().to_string();
            if seen.insert(c.clone()) {
                questions.push(c);
            }
        }
    }
    for a in &record.answers {
        if a.role == "user" && !a.content.trim().is_empty() {
            let c = a.content.trim().to_string();
            if seen.insert(c.clone()) {
                questions.push(c);
            }
        }
    }
    let my_spoken_count = record
        .transcripts
        .iter()
        .filter(|t| t.source == "mic" && t.is_final && !t.content.trim().is_empty())
        .count();
    let answer_count = record
        .answers
        .iter()
        .filter(|a| a.role == "assistant" && !a.content.trim().is_empty())
        .count();

    InterviewReviewDigest {
        question_count: questions.len(),
        my_spoken_count,
        answer_count,
        questions,
    }
}
