//! Ultra-low-latency (<0.1ms) technical & bilingual ASR transcript normalizer.
//! Normalizes universal spaced English acronyms and Chinese homophones common in meeting audio,
//! plus dynamically extracts project/domain terms from the active user's own loaded library
//! (zero hardcoded private project names in source).

use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::HashSet;

static SPACED_ACRONYMS: Lazy<Vec<(Regex, &'static str)>> = Lazy::new(|| {
    let pairs: &[(&str, &str)] = &[
        (r"(?i)\bR\s+A\s+G\b", "RAG"),
        (r"(?i)\bB\s*M\s*(?:2\s*5\b|二\s*五|二十五)", "BM25"),
        (r"(?i)(?:\bK\s*V|凯\s*V)\s*(?:cache\b|凯奇|卡奇|缓存)", "KV Cache"),
        (r"(?:\b[vV]|微)\s*L\s*L\s*M\b", "vLLM"),
        (r"(?i)\bV\s+L\s+A\b", "VLA"),
        (r"(?i)\bV\s+L\s+M\b", "VLM"),
        (r"(?i)\bL\s+L\s+M\b", "LLM"),
        (r"(?i)\bS\s+F\s+T\b", "SFT"),
        (r"(?i)\bD\s+P\s+O\b", "DPO"),
        (r"(?i)\bP\s+P\s+O\b", "PPO"),
        (r"(?i)\bG\s+R\s+P\s+O\b", "GRPO"),
        (r"(?i)\bR\s+L\s+H\s+F\b", "RLHF"),
        (r"(?i)\bL\s*o\s*R\s*A\b", "LoRA"),
        (r"(?i)\bQ\s*L\s*o\s*R\s*A\b", "QLoRA"),
        (r"(?i)\bM\s+C\s+P\b", "MCP"),
        (r"(?i)\bR\s*e\s*A\s*c\s*t\b", "ReAct"),
        (r"\bC\s*o\s*T\b", "CoT"),
        (r"(?i)\bM\s+H\s+A\b", "MHA"),
        (r"(?i)\bG\s+Q\s+A\b", "GQA"),
        (r"(?i)\bM\s+Q\s+A\b", "MQA"),
        (r"(?i)\bQ\s+K\s+V\b", "QKV"),
        (r"(?i)\bR\s*o\s*P\s*E\b", "RoPE"),
        (r"(?i)\bM\s+V\s+C\s+C\b", "MVCC"),
        (r"(?i)\bg\s*R\s*P\s*C\b", "gRPC"),
        (r"(?i)\bR\s+P\s+C\b", "RPC"),
        (r"(?i)\bT\s+C\s+P\b", "TCP"),
        (r"(?i)\bU\s+D\s+P\b", "UDP"),
        (r"(?i)\bH\s+T\s+T\s+P\s*S\b", "HTTPS"),
        (r"(?i)\bH\s+T\s+T\s+P\b", "HTTP"),
        (r"(?i)\bS\s+Q\s+L\b", "SQL"),
        (r"(?i)\bA\s+P\s+I\b", "API"),
        (r"(?i)\bJ\s+S\s+O\s+N\b", "JSON"),
        (r"(?i)\bR\s+R\s+F\b", "RRF"),
        (r"(?i)\bD\s+A\s+G\b", "DAG"),
        (r"(?i)\bH\s+N\s+S\s+W\b", "HNSW"),
        (r"(?i)\bI\s+V\s+F\b", "IVF"),
        (r"(?i)\bA\s+Q\s+S\b", "AQS"),
        (r"(?i)\bJ\s+V\s+M\b", "JVM"),
        (r"(?i)\bC\s+A\s+S\b", "CAS"),
        (r"(?i)\bT\s+L\s+S\b", "TLS"),
        (r"(?i)\bG\s+I\s+L\b", "GIL"),
        (r"\bM\s*o\s*E\b", "MoE"),
        (r"(?i)\bC\s+U\s+D\s+A\b", "CUDA"),
        (r"(?i)\bO\s+N\s+N\s+X\b", "ONNX"),
        (r"\b[kK]\s*(?:8|八)\s*[sS]\b", "K8s"),
        (r"(?i)\bs\s*g\s*lang\b", "SGLang"),
        (r"(?i)\bdeep\s*seek\b", "DeepSeek"),
        (r"(?i)\bq\s*wen\b", "Qwen"),
        (r"(?i)\bgraph\s*r\s*a\s*g\b", "GraphRAG"),
        (r"(?i)\blight\s*r\s*a\s*g\b", "LightRAG"),
        (r"(?i)\bfast\s*a\s*p\s*i\b", "FastAPI"),
        (r"(?i)\bp\s*g\s*vector\b", "pgvector"),
        (r"(?i)\bpost\s*gre\s*(?:s\s*q\s*l|s)\b", "PostgreSQL"),
        (r"(?i)\bpy\s*dantic\b", "Pydantic"),
        (r"(?i)\belastic\s*search\b", "Elasticsearch"),
        (r"(?i)\bdeep\s*speed\b", "DeepSpeed"),
        (r"(?i)\btensor\s*r\s*t\b", "TensorRT"),
        (r"(?i)\bpy\s*torch\b", "PyTorch"),
        (r"(?i)\bclick\s*house\b", "ClickHouse"),
        (r"(?i)\brocket\s*m\s*q\b", "RocketMQ"),
        (r"(?i)\brabbit\s*m\s*q\b", "RabbitMQ"),
        (r"(?i)\binno\s*d\s*b\b", "InnoDB"),
        (r"(?i)\bread\s+view\b", "ReadView"),
        (r"(?i)\bthread\s+local\b", "ThreadLocal"),
        (r"(?i)\bweb\s+socket\b", "WebSocket"),
        (r"(?i)\btime\s*[_\s-]\s*wait\b", "TIME_WAIT"),
    ];
    pairs
        .iter()
        .filter_map(|(pat, rep)| Regex::new(pat).ok().map(|r| (r, *rep)))
        .collect()
});

static HOMOPHONES: Lazy<Vec<(Regex, &'static str)>> = Lazy::new(|| {
    let pairs: &[(&str, &str)] = &[
        (r"(?:瑞格|拉格)(\s*(?:系统|知识库|检索|架构|流程|问答|方案|链路|落地|评估|框架))", "RAG $1"),
        (r"(?i)(?:凯\s*V|K\s*V)\s*(?:凯奇|卡奇)", "KV Cache"),
        (r"(?i)(?:佩奇的?\s*attention|paged\s*attention)", "PagedAttention"),
        (r"(?i)(?:瑞兰克|re\s*-\s*rank)", "Rerank"),
        (r"(?i)(?:克罗斯\s*encoder|cross\s+encoder)", "Cross-Encoder"),
        (r"(?:因拜定|因白定)", "Embedding"),
        (r"(?:罗拉|洛拉)(\s*(?:微调|训练|权重|矩阵|低秩|参数|适配))", "LoRA $1"),
        (r"(?:托肯|头肯)(\s*(?:数|长度|窗口|上限|消耗|生成|切分|压缩|预算))", "Token $1"),
        (r"(?:埃真特|艾真特)(\s*(?:系统|框架|编排|工作流|多智能体|工具|开发|落地))", "Agent $1"),
        (r"(?i)(?:郎链|兰链|lang\s+chain)", "LangChain"),
        (r"(?i)(?:郎格拉夫|lang\s+graph)", "LangGraph"),
        (r"(?:瑞迪斯|雷迪斯)", "Redis"),
        (r"卡夫卡", "Kafka"),
        (r"(?i)(?:买\s*SQL|麦\s*SQL|my\s+sql)", "MySQL"),
        (r"(?i)(?:米尔武斯|milvus)", "Milvus"),
        (r"(?i)(?:法伊斯|faiss)", "FAISS"),
        (r"(?i)(?:索夫特麦克斯|soft\s+max)", "Softmax"),
        (r"(?i)(?:萨尔夫\s*attention|self\s+attention)", "Self-Attention"),
        (r"(?i)(?:特兰斯佛默|trans\s+former)", "Transformer"),
        (r"(?i)(?:弗莱什\s*attention|flash\s+attention)", "FlashAttention"),
        (r"(?i)(?:迪普斯皮德|deep\s+speed)", "DeepSpeed"),
        (r"(?i)(?:派\s*torch|py\s+torch)", "PyTorch"),
        (r"(?:刀客|多克)(\s*(?:容器|镜像|部署|编排|集群|Compose))", "Docker $1"),
        (r"(?i)(?:库伯内蒂斯|kuber\s*netes)", "Kubernetes"),
        (r"(?i)(?:衣破|伊破|e\s+poll)(\s*(?:多路复用|模型|机制|水平触发|边缘触发|内核|事件|红黑树))", "epoll $1"),
        (r"(?i)B\s*加\s*树", "B+树"),
        (r"(?:迪普西克|深度求索)", "DeepSeek"),
        (r"(?i)格拉夫\s*(?:瑞格|拉格|RAG)", "GraphRAG"),
        (r"(?i)莱特\s*(?:瑞格|拉格|RAG)", "LightRAG"),
        (r"(?i)(?:克劳德\s*code|claude\s+code)", "Claude Code"),
        (r"(?:扣哒|酷达)(\s*(?:核函数|算子|编程|加速|显存|内核|流|线程块|版本|环境))", "CUDA $1"),
        (r"(?:特里顿)(\s*(?:算子|内核|推理|部署|服务|编译))", "Triton $1"),
        (r"(?i)法斯特\s*API", "FastAPI"),
        (r"(?i)(?:波斯特格雷|P\s*G\s*数据库)", "PostgreSQL"),
        (r"(?:普罗米修斯)(\s*(?:监控|指标|告警|采集))", "Prometheus $1"),
        (r"格拉法纳", "Grafana"),
        (r"(?i)(?:洛克斯\s*D\s*B|rocks\s+d\s*b)", "RocksDB"),
        (r"(?i)(?:克里克|克利克)\s*(?:house|豪斯)", "ClickHouse"),
        (r"(?i)(?:艾斯\s*G|S\s*G)\s*(?:郎|浪)", "SGLang"),
        (r"(?i)\bA\s+W\s+Q\b", "AWQ"),
        (r"(?i)\bG\s+P\s+T\s+Q\b", "GPTQ"),
        (r"(?i)(?:切克\s*(?:pointer|波因特)|check\s+pointer)", "Checkpointer"),
    ];
    pairs
        .iter()
        .filter_map(|(pat, rep)| Regex::new(pat).ok().map(|r| (r, *rep)))
        .collect()
});

static MULTI_SPACE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s{2,}").unwrap());
static ASCII_IDENT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\b[A-Z][A-Za-z0-9_+.-]{2,24}\b").unwrap());

const STOP_TERMS: &[&str] = &[
    "http", "https", "html", "json", "true", "false", "null", "void", "this", "that", "with",
    "from", "have", "your", "work", "team", "data", "code", "test", "user",
];

/// Extract dynamic ASCII proper-noun terms (project names, library tags, etc.) from the active user's loaded cards and resume/JD.
pub fn extract_dynamic_terms<'a>(
    card_projects_and_tags: impl Iterator<Item = &'a str>,
    resume_and_jd: &str,
) -> Vec<String> {
    let stop: HashSet<&str> = STOP_TERMS.iter().copied().collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for raw in card_projects_and_tags {
        let t = raw.trim();
        if t.len() >= 3
            && t.len() <= 28
            && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '+'))
            && t.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
            && !stop.contains(t.to_ascii_lowercase().as_str())
            && seen.insert(t.to_ascii_lowercase())
        {
            out.push(t.to_string());
            if out.len() >= 48 {
                return out;
            }
        }
    }

    let snippet: String = resume_and_jd.chars().take(16_000).collect();
    for m in ASCII_IDENT_RE.find_iter(&snippet) {
        let tok = m.as_str();
        let has_mixed_or_acronym = tok.chars().any(|c| c.is_ascii_lowercase()) || tok.len() >= 3;
        if has_mixed_or_acronym
            && !stop.contains(tok.to_ascii_lowercase().as_str())
            && seen.insert(tok.to_ascii_lowercase())
        {
            out.push(tok.to_string());
            if out.len() >= 48 {
                break;
            }
        }
    }
    out
}

/// Normalize ASR transcript using universal tech lexicon + runtime dynamic user terms.
pub fn normalize_speech_text(raw: &str, dynamic_terms: &[String]) -> String {
    if raw.trim().is_empty() {
        return String::new();
    }
    let mut text = raw.to_string();
    for (re, rep) in SPACED_ACRONYMS.iter() {
        text = re.replace_all(&text, *rep).into_owned();
    }
    for (re, rep) in HOMOPHONES.iter() {
        text = re.replace_all(&text, *rep).into_owned();
    }
    for term in dynamic_terms {
        if term.len() < 3 {
            continue;
        }
        let escaped = regex::escape(term);
        if let Ok(re) = Regex::new(&format!(r"(?i)\b{}\b", escaped)) {
            text = re.replace_all(&text, term.as_str()).into_owned();
        }
    }
    MULTI_SPACE.replace_all(&text, " ").trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_spaced_acronyms_and_chinese_homophones() {
        assert_eq!(
            normalize_speech_text("请讲讲 瑞格 系统里 B M 2 5 和 K V 凯奇 怎么配合", &[]),
            "请讲讲 RAG 系统里 BM25 和 KV Cache 怎么配合"
        );
        assert_eq!(
            normalize_speech_text("瑞迪斯 和 买 SQL 的 M V C C 区别", &[]),
            "Redis 和 MySQL 的 MVCC 区别"
        );
    }

    #[test]
    fn applies_runtime_dynamic_terms_without_hardcoding() {
        let terms = vec!["AcmeSearch".to_string()];
        assert_eq!(
            normalize_speech_text("介绍一下 acmesearch 的架构", &terms),
            "介绍一下 AcmeSearch 的架构"
        );
    }
}
