//! Utterance semantic trajectory & speech-intent classifier.
//! Detects listening backchannels ("嗯/好的/OK"), declarative echo setups ("我看你简历里写..."),
//! dangling incomplete clauses, visual deictic cues ("看一下屏幕这道题"), barge-in pivots,
//! and semantic completeness for speculative full-duplex answering.

use crate::prompts::classify_question_type;
use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::HashSet;

static BACKCHANNEL_CLEAN_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[\s，。！？、,.!?~～…—\-]+").unwrap());
static BACKCHANNEL_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:嗯+|啊+|哦+|噢+|好(?:的|吧|嘞|呀|啊)?|对(?:的|啊|呀|呢)?|是(?:的|啊|呀)?|行(?:的|吧|啊)?|明白(?:了)?|了解(?:了)?|知道了|收到|可以(?:的)?|没问题|有道理|继续(?:说|讲)?|你继续(?:说|讲)?|听得见|ok|okay|yes|yeah|yep|right|uhhuh|mhm){1,3}$").unwrap()
});
static EXPLICIT_PROMPT_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:怎么|如何|怎样|咋|为什么|为何|凭什么|图啥|什么|啥|哪(?:个|些|块|里|种|几|点|部分)|多少|谁|是否|有没有|能不能|能否|可不可以|会不会|是不是|对不对|行不行|讲讲|讲一下|说说|说一下|聊聊|聊一下|细说|谈谈|自我介绍|介绍(?:一下|下)?|分享(?:一下|下)?|解释|分析|对比|阐述|简述|拆解|复盘|展开|手撕|写(?:个|一|段|道)?代码|实现|设计|假如|假设|如果|要是|吗|么|[？?])").unwrap()
});
static ACTIONABLE_CUE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:区别|异同|优劣|优缺点|原理|复杂度|瓶颈|难点|亮点|挑战|取舍|权衡|有啥坑|什么坑|差在哪|卡在哪)").unwrap()
});
static DECLARATIVE_ECHO_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^(?:(?:嗯+|好(?:的|吧)?|行|对|那|另外|还有|ok|okay)[，,、\s]*)*(?:(?:我)?看(?:到)?(?:你(?:的)?|咱们)?(?:简历|材料|资料|项目|论文|代码)|你(?:的)?(?:简历|材料|论文)(?:里|上|中)?(?:写|说|提到)|(?:你|我)?(?:刚才|前面|刚刚)(?:也)?(?:听你)?(?:提到|说|讲到|讲|聊到))").unwrap()
});
static DANGLING_END_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:怎么|如何|怎样|为什么|为何|关于|对于|针对|通过|基于|利用|使用|采用|除了|把|被|让|给|和|与|跟|或者|以及|还是|而且|并且|如果|假如|假设|要是|因为|所以|比如|例如|的时候|的话|过程中|情况下|场景下|[,，、：:—–-])$").unwrap()
});
static VISUAL_DEICTIC_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:看(?:一下|下|一看|看)?(?:我(?:们)?(?:这边|这里)?)?(?:的)?(?:屏幕|投屏|共享(?:屏幕|画面|窗口)?|当前画面|白板|(?:代码)?编辑器|\bide\b|聊天(?:框|区|窗口)|公屏)|(?:屏幕|投屏|共享屏幕|白板|编辑器|公屏)(?:上|里|中)(?:面)?(?:的)?(?:这(?:道|个|段|行|张|份|页|题)|题目|代码|问题)|(?:投屏|共享屏幕)(?:给你的|上的|里的))").unwrap()
});
static BARGE_IN_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:不对|等一下|等等|停一下|打断一下|先不(?:聊|说|讲)|换(?:个|道|一题|个问题|个方向)|我是问|我想问|另外(?:问|想问)?|再问(?:一个|一道)?)").unwrap()
});
static DEEP_DIVE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:展开(?:讲|说|聊|细说)|细说|深入(?:讲|说|聊)?|深挖|底层(?:原理|实现|机制)|具体(?:怎么|如何)|进一步|再往深|源码|细节)").unwrap()
});
static ASCII_TOK_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[A-Za-z][A-Za-z0-9_+.#-]{1,30}").unwrap());

#[derive(Debug, Clone)]
pub struct TrajectoryAnalysis {
    pub clean_text: String,
    pub question_type: &'static str,
    pub is_backchannel: bool,
    pub is_dangling: bool,
    pub is_visual_deictic: bool,
    pub is_barge_in: bool,
    pub is_deep_dive: bool,
    pub has_question_cue: bool,
    pub ready_for_speculative_draft: bool,
    pub core_terms: HashSet<String>,
}

pub fn is_listening_backchannel(text: &str) -> bool {
    let clean = BACKCHANNEL_CLEAN_RE.replace_all(text, "");
    if clean.is_empty() || clean.chars().count() > 10 {
        return false;
    }
    BACKCHANNEL_RE.is_match(&clean)
}

pub fn is_visual_deictic_question(text: &str) -> bool {
    text.chars().count() >= 4 && VISUAL_DEICTIC_RE.is_match(text)
}

pub fn is_barge_in_cue(text: &str) -> bool {
    BARGE_IN_RE.is_match(text)
}

pub fn is_explicit_deep_dive(text: &str) -> bool {
    DEEP_DIVE_RE.is_match(text)
}

pub fn is_dangling_setup_clause(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.chars().count() < 6 {
        return true;
    }
    if trimmed.ends_with('？') || trimmed.ends_with('?') {
        return false;
    }
    if DECLARATIVE_ECHO_RE.is_match(trimmed) && !EXPLICIT_PROMPT_RE.is_match(trimmed) {
        return true;
    }
    if DANGLING_END_RE.is_match(trimmed) {
        return true;
    }
    false
}

pub fn extract_core_terms(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    for m in ASCII_TOK_RE.find_iter(text) {
        let tok = m
            .as_str()
            .trim_matches(|c: char| matches!(c, '.' | '_' | '-'))
            .to_ascii_lowercase();
        if tok.len() >= 2 {
            out.insert(tok);
        }
    }
    // Extract CJK bigrams for fast semantic overlap scoring
    let mut run = Vec::new();
    for ch in text.chars() {
        if matches!(ch as u32, 0x4E00..=0x9FFF) {
            run.push(ch);
        } else {
            push_cjk_bigrams(&run, &mut out);
            run.clear();
        }
    }
    push_cjk_bigrams(&run, &mut out);
    out
}

fn push_cjk_bigrams(run: &[char], out: &mut HashSet<String>) {
    if run.len() < 2 {
        return;
    }
    const STOP: &[&str] = &[
        "请问", "一下", "什么", "怎么", "如何", "为什么", "我们", "你们", "自己", "项目", "里面",
        "这个", "那个", "可以", "有没有", "介绍", "讲讲", "说说", "聊聊", "刚才", "简历",
    ];
    for w in run.windows(2) {
        let bg: String = w.iter().collect();
        if !STOP.contains(&bg.as_str()) {
            out.insert(bg);
        }
    }
}

pub fn analyze_trajectory(raw: &str) -> TrajectoryAnalysis {
    let clean_text = raw.trim().to_string();
    let is_backchannel = is_listening_backchannel(&clean_text);
    let is_dangling = is_dangling_setup_clause(&clean_text);
    let is_visual_deictic = is_visual_deictic_question(&clean_text);
    let is_barge_in = is_barge_in_cue(&clean_text);
    let is_deep_dive = is_explicit_deep_dive(&clean_text);
    let has_question_cue =
        EXPLICIT_PROMPT_RE.is_match(&clean_text) || ACTIONABLE_CUE_RE.is_match(&clean_text);
    let core_terms = extract_core_terms(&clean_text);
    let question_type = classify_question_type(&clean_text);
    let ready_for_speculative_draft = !is_backchannel
        && !is_dangling
        && has_question_cue
        && clean_text.chars().count() >= 8
        && core_terms.len() >= 2;

    TrajectoryAnalysis {
        clean_text,
        question_type,
        is_backchannel,
        is_dangling,
        is_visual_deictic,
        is_barge_in,
        is_deep_dive,
        has_question_cue,
        ready_for_speculative_draft,
        core_terms,
    }
}

/// Jaccard similarity between two trajectories' core terms (detects topic shift / barge-in).
pub fn trajectory_overlap(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let inter = a.intersection(b).count() as f64;
    let union = a.union(b).count() as f64;
    if union == 0.0 {
        0.0
    } else {
        inter / union
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_backchannels_and_dangling_setups() {
        assert!(analyze_trajectory("嗯嗯，好的明白").is_backchannel);
        assert!(analyze_trajectory("我看你简历里写了一个分布式缓存").is_dangling);
        let q = analyze_trajectory("Redis 缓存击穿和缓存穿透有什么区别？");
        assert!(!q.is_backchannel);
        assert!(!q.is_dangling);
        assert!(q.ready_for_speculative_draft);
        assert!(analyze_trajectory("你看一下我共享屏幕上的这道算法题").is_visual_deictic);
    }
}
