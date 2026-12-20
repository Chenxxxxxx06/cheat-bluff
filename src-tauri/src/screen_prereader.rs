//! Background silent screen-diff OCR coding problem pre-reader.
//! Samples a 64x36 luminance grid on raw Win32 BitBlt BGRA buffers (<0.2ms!),
//! detects screen changes & frame stability, then runs zero-cost offline Windows WinRT OCR
//! (<80ms!) to pre-cache coding problem text before the interviewer finishes speaking.

use crate::win32_stealth::CapturedFrame;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PREREAD_GRID_W: usize = 64;
pub const PREREAD_GRID_H: usize = 36;
pub const DEFAULT_SCREEN_PREREAD_TTL_MS: u64 = 240_000;

const INTERIOR_ROW_START: usize = 2;
const INTERIOR_ROW_END: usize = PREREAD_GRID_H - 2;
const CHANGE_MAD_THRESHOLD: f64 = 0.024;
const CHANGE_CELL_RATIO_THRESHOLD: f64 = 0.042;
const STABLE_MAD_THRESHOLD: f64 = 0.014;
const STABLE_CELL_RATIO_THRESHOLD: f64 = 0.025;
const MIN_TEXT_EDGE_DENSITY: f64 = 0.032;

static DIAGRAM_ONLY_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:架构图|时序图|流程图|拓扑图|部署图|状态机图|类图|\bUML\b|\bER\s*图|火焰图|监控大盘)").unwrap()
});
static SCREEN_CODING_TRIGGER_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:(?:做|写|看|聊|来|出|考)(?:一)?(?:道|个)(?:在线)?(?:代码|算法|编程|手撕|机试|笔试|力扣|leetcode|牛客)题|手撕(?:一)?(?:道|个|段)?(?:代码|算法|题|编程)?|这(?:道|个)(?:代码|算法|编程)题(?:怎么|有什么思路|思路))").unwrap()
});
static RE_DESC: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:题目描述|问题描述|代码题|算法题|编程题|在线编程|力扣|LeetCode|牛客|Nowcoder|Problem\s+Description)").unwrap()
});
static RE_EXAMPLE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)(?:示例\s*[1一2二]|样例\s*[1一2二]?|Example\s*[12])").unwrap());
static RE_INPUT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)(?:输入(?:描述|格式|样例)?\s*[:：]|Input\s*:)").unwrap());
static RE_OUTPUT: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)(?:输出(?:描述|格式|样例)?\s*[:：]|Output\s*:)").unwrap());
static RE_CONSTRAINTS: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:数据范围|约束(?:条件)?|Constraints\s*:|时间限制|空间限制|10\s*\^\s*\d)").unwrap()
});
static RE_GIVEN: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?:给你一个|给定一个|给定(?:整数|数组|字符串|链表|二叉树|矩阵)|请你(?:实现|设计|编写|返回|找出|计算))").unwrap()
});
static RE_CODE_TMPL: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)(?:class\s+Solution|def\s+\w+\s*\(|public\s+\w+\s+\w+\s*\(|vector<|func\s+\w+\s*\(|function\s+\w+\s*\()").unwrap()
});

#[derive(Debug, Clone)]
pub struct LuminanceFingerprint {
    pub grid: [u8; PREREAD_GRID_W * PREREAD_GRID_H],
    pub text_edge_density: f64,
}

#[derive(Debug, Clone)]
pub struct FrameDiff {
    pub mad: f64,
    pub changed_cell_ratio: f64,
    pub is_changed: bool,
    pub is_stable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreReadCodingProblem {
    pub is_coding_problem: bool,
    pub coding_score: f64,
    pub problem_title: String,
    pub problem_text: String,
    pub detected_language: String,
    pub captured_at_ms: u64,
}

pub fn is_screen_coding_trigger(question: &str, is_visual_deictic: bool) -> bool {
    let q = question.trim();
    if q.chars().count() < 4 || DIAGRAM_ONLY_RE.is_match(q) {
        return false;
    }
    if SCREEN_CODING_TRIGGER_RE.is_match(q) {
        return true;
    }
    is_visual_deictic && !q.contains("报错") && !q.contains("异常堆栈") && !q.contains("崩溃日志")
}

pub fn compute_luminance_fingerprint(frame: &CapturedFrame) -> Option<LuminanceFingerprint> {
    let w = frame.width as usize;
    let h = frame.height as usize;
    if w < PREREAD_GRID_W || h < PREREAD_GRID_H || frame.bgra.len() < w * h * 4 {
        return None;
    }
    let mut grid = [0u8; PREREAD_GRID_W * PREREAD_GRID_H];
    for gy in 0..PREREAD_GRID_H {
        let sy = (((gy as f64 + 0.5) * h as f64) / PREREAD_GRID_H as f64)
            .floor()
            .min((h - 1) as f64) as usize;
        let row_base = sy * w * 4;
        let grid_row = gy * PREREAD_GRID_W;
        for gx in 0..PREREAD_GRID_W {
            let sx = (((gx as f64 + 0.5) * w as f64) / PREREAD_GRID_W as f64)
                .floor()
                .min((w - 1) as f64) as usize;
            let px = row_base + sx * 4;
            let b = frame.bgra[px] as u32;
            let g = frame.bgra[px + 1] as u32;
            let r = frame.bgra[px + 2] as u32;
            grid[grid_row + gx] = ((r * 77 + g * 150 + b * 29) >> 8) as u8;
        }
    }

    let mut edges = 0usize;
    let mut pairs = 0usize;
    for gy in INTERIOR_ROW_START..INTERIOR_ROW_END {
        let row = gy * PREREAD_GRID_W;
        for gx in 0..(PREREAD_GRID_W - 1) {
            pairs += 1;
            if grid[row + gx + 1].abs_diff(grid[row + gx]) >= 24 {
                edges += 1;
            }
        }
    }
    let text_edge_density = if pairs > 0 {
        edges as f64 / pairs as f64
    } else {
        0.0
    };
    Some(LuminanceFingerprint {
        grid,
        text_edge_density,
    })
}

pub fn compute_frame_diff(a: &LuminanceFingerprint, b: &LuminanceFingerprint) -> FrameDiff {
    let mut abs_sum = 0u64;
    let mut changed = 0usize;
    let mut count = 0usize;
    for gy in INTERIOR_ROW_START..INTERIOR_ROW_END {
        let row = gy * PREREAD_GRID_W;
        for gx in 0..PREREAD_GRID_W {
            let d = a.grid[row + gx].abs_diff(b.grid[row + gx]);
            abs_sum += d as u64;
            if d >= 18 {
                changed += 1;
            }
            count += 1;
        }
    }
    let mad = if count > 0 {
        abs_sum as f64 / (count as f64 * 255.0)
    } else {
        0.0
    };
    let ratio = if count > 0 {
        changed as f64 / count as f64
    } else {
        0.0
    };
    FrameDiff {
        mad,
        changed_cell_ratio: ratio,
        is_changed: mad >= CHANGE_MAD_THRESHOLD || ratio >= CHANGE_CELL_RATIO_THRESHOLD,
        is_stable: mad <= STABLE_MAD_THRESHOLD && ratio <= STABLE_CELL_RATIO_THRESHOLD,
    }
}

pub fn analyze_coding_ocr_text(raw: &str) -> PreReadCodingProblem {
    let cleaned: String = raw
        .replace("\r\n", "\n")
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    let compact_len = cleaned.chars().filter(|c| !c.is_whitespace()).count();
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if compact_len < 28 {
        return PreReadCodingProblem {
            is_coding_problem: false,
            coding_score: 0.0,
            problem_title: String::new(),
            problem_text: String::new(),
            detected_language: "general".to_string(),
            captured_at_ms: now_ms,
        };
    }

    let mut score = 0.0;
    if RE_DESC.is_match(&cleaned) {
        score += 2.5;
    }
    if RE_EXAMPLE.is_match(&cleaned) {
        score += 2.5;
    }
    if RE_INPUT.is_match(&cleaned) && RE_OUTPUT.is_match(&cleaned) {
        score += 2.5;
    }
    if RE_CONSTRAINTS.is_match(&cleaned) {
        score += 2.0;
    }
    if RE_GIVEN.is_match(&cleaned) {
        score += 2.0;
    }
    if RE_CODE_TMPL.is_match(&cleaned) {
        score += 2.0;
    }

    let title = cleaned
        .lines()
        .find(|l| l.chars().count() >= 4 && l.chars().count() <= 48)
        .unwrap_or("")
        .to_string();
    let lang = if cleaned.contains("def ") || cleaned.contains("self,") {
        "python"
    } else if cleaned.contains("vector<") || cleaned.contains("#include") {
        "cpp"
    } else if cleaned.contains("public ") && cleaned.contains("Solution") {
        "java"
    } else if cleaned.contains("func ") {
        "go"
    } else {
        "python"
    }
    .to_string();

    PreReadCodingProblem {
        is_coding_problem: score >= 4.0,
        coding_score: score,
        problem_title: title,
        problem_text: cleaned.chars().take(4000).collect(),
        detected_language: lang,
        captured_at_ms: now_ms,
    }
}

#[derive(Default)]
pub struct ScreenPreReaderState {
    last_fp: Option<LuminanceFingerprint>,
    pending_changed: bool,
    pub latest_problem: Option<PreReadCodingProblem>,
}

impl ScreenPreReaderState {
    /// Feed a new captured frame; returns true if we should run offline WinRT OCR on this frame now.
    pub fn should_run_ocr(&mut self, frame: &CapturedFrame) -> bool {
        let Some(fp) = compute_luminance_fingerprint(frame) else {
            return false;
        };
        if fp.text_edge_density < MIN_TEXT_EDGE_DENSITY {
            self.last_fp = Some(fp);
            self.pending_changed = false;
            return false;
        }
        let trigger = match &self.last_fp {
            None => true,
            Some(prev) => {
                let diff = compute_frame_diff(prev, &fp);
                if diff.is_changed {
                    self.pending_changed = true;
                    false
                } else if self.pending_changed && diff.is_stable {
                    self.pending_changed = false;
                    true
                } else {
                    false
                }
            }
        };
        self.last_fp = Some(fp);
        trigger
    }

    pub fn update_from_ocr(&mut self, ocr_text: &str) -> Option<PreReadCodingProblem> {
        let parsed = analyze_coding_ocr_text(ocr_text);
        if parsed.is_coding_problem {
            self.latest_problem = Some(parsed.clone());
            Some(parsed)
        } else {
            None
        }
    }

    pub fn fresh_problem(&self, now_ms: u64) -> Option<&PreReadCodingProblem> {
        self.latest_problem.as_ref().filter(|p| {
            now_ms.saturating_sub(p.captured_at_ms) <= DEFAULT_SCREEN_PREREAD_TTL_MS
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scores_coding_problem_ocr_cleanly() {
        let sample = "146. LRU 缓存\n题目描述：请你设计并实现一个满足 LRU 缓存约束的数据结构。\n示例 1：\n输入：[\"LRUCache\", \"put\"]\n输出：[null, null]\n数据范围：1 <= capacity <= 3000\nclass Solution:\n    def get(self, key: int) -> int:";
        let res = analyze_coding_ocr_text(sample);
        assert!(res.is_coding_problem);
        assert!(res.coding_score >= 8.0);
        assert_eq!(res.detected_language, "python");
    }
}
