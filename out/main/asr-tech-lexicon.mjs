// Ultra-low-latency (<0.3ms) technical & bilingual ASR transcript normalizer
// Fixes spaced-out English acronyms and Chinese homophones common in compressed meeting audio.

import { PROJECT_NAMES } from "./knowledge/spoken-answer.mjs";

const SPACED_ACRONYM_RULES = [
  [/\bR\s+A\s+G\b/giu, "RAG"],
  [/(?<![A-Za-z0-9])B\s*M\s*(?:2\s*5\b|二\s*五|二十五)/giu, "BM25"],
  [/(?:(?<![A-Za-z0-9])K\s*V|凯\s*V)\s*(?:cache\b|凯奇|卡奇|缓存)/giu, "KV Cache"],
  [/(?:(?<![A-Za-z0-9])[vV]|微)\s*L\s*L\s*M\b/gu, "vLLM"],
  [/\bV\s+L\s+A\b/giu, "VLA"],
  [/\bV\s+L\s+M\b/giu, "VLM"],
  [/\bL\s+L\s+M\b/giu, "LLM"],
  [/\bS\s+F\s+T\b/giu, "SFT"],
  [/\bD\s+P\s+O\b/giu, "DPO"],
  [/\bP\s+P\s+O\b/giu, "PPO"],
  [/\bG\s+R\s+P\s+O\b/giu, "GRPO"],
  [/\bR\s+L\s+H\s+F\b/giu, "RLHF"],
  [/\bL\s*o\s*R\s*A\b/giu, "LoRA"],
  [/\bQ\s*L\s*o\s*R\s*A\b/giu, "QLoRA"],
  [/\bM\s+C\s+P\b/giu, "MCP"],
  [/\bR\s*e\s*A\s*c\s*t\b/giu, "ReAct"],
  [/\bC\s*o\s*T\b/gu, "CoT"],
  [/\bM\s+H\s+A\b/giu, "MHA"],
  [/\bG\s+Q\s+A\b/giu, "GQA"],
  [/\bM\s+Q\s+A\b/giu, "MQA"],
  [/\bQ\s+K\s+V\b/giu, "QKV"],
  [/\bR\s*o\s*P\s*E\b/giu, "RoPE"],
  [/\bM\s+V\s+C\s+C\b/giu, "MVCC"],
  [/\bg\s*R\s*P\s*C\b/giu, "gRPC"],
  [/\bR\s+P\s+C\b/giu, "RPC"],
  [/\bT\s+C\s+P\b/giu, "TCP"],
  [/\bU\s+D\s+P\b/giu, "UDP"],
  [/\bH\s+T\s+T\s+P\s*S\b/giu, "HTTPS"],
  [/\bH\s+T\s+T\s+P\b/giu, "HTTP"],
  [/\bS\s+Q\s+L\b/giu, "SQL"],
  [/\bA\s+P\s+I\b/giu, "API"],
  [/\bJ\s+S\s+O\s+N\b/giu, "JSON"],
  [/\bR\s+R\s+F\b/giu, "RRF"],
  [/\bD\s+A\s+G\b/giu, "DAG"],
  [/\bU\s+S\s+D\b/giu, "USD"],
  [/\bH\s+N\s+S\s+W\b/giu, "HNSW"],
  [/\bI\s+V\s+F\b/giu, "IVF"],
  [/\bA\s+Q\s+S\b/giu, "AQS"],
  [/\bJ\s+V\s+M\b/giu, "JVM"],
  [/\bC\s+A\s+S\b/giu, "CAS"],
  [/\bT\s+L\s+S\b/giu, "TLS"],
  [/\bG\s+I\s+L\b/giu, "GIL"],
  [/\bM\s*o\s*E\b/gu, "MoE"],
  [/\bC\s+U\s+D\s+A\b/giu, "CUDA"],
  [/\bO\s+N\s+N\s+X\b/giu, "ONNX"],
  [/(?<![A-Za-z0-9])[kK]\s*(?:8|八)\s*[sS]\b/gu, "K8s"],
  [/(?<![A-Za-z0-9])s\s*g\s*lang\b/giu, "SGLang"],
  [/(?<![A-Za-z0-9])deep\s*seek\b/giu, "DeepSeek"],
  [/(?<![A-Za-z0-9])q\s*wen\b/giu, "Qwen"],
  [/(?<![A-Za-z0-9])graph\s*r\s*a\s*g\b/giu, "GraphRAG"],
  [/(?<![A-Za-z0-9])light\s*r\s*a\s*g\b/giu, "LightRAG"],
  [/(?<![A-Za-z0-9])fast\s*a\s*p\s*i\b/giu, "FastAPI"],
  [/(?<![A-Za-z0-9])p\s*g\s*vector\b/giu, "pgvector"],
  [/(?<![A-Za-z0-9])post\s*gre\s*(?:s\s*q\s*l|s)\b/giu, "PostgreSQL"],
  [/(?<![A-Za-z0-9])py\s*dantic\b/giu, "Pydantic"],
  [/(?<![A-Za-z0-9])elastic\s*search\b/giu, "Elasticsearch"],
  [/(?<![A-Za-z0-9])deep\s*speed\b/giu, "DeepSpeed"],
  [/(?<![A-Za-z0-9])tensor\s*r\s*t\b/giu, "TensorRT"],
  [/(?<![A-Za-z0-9])py\s*torch\b/giu, "PyTorch"],
  [/(?<![A-Za-z0-9])click\s*house\b/giu, "ClickHouse"],
  [/(?<![A-Za-z0-9])rocket\s*m\s*q\b/giu, "RocketMQ"],
  [/(?<![A-Za-z0-9])rabbit\s*m\s*q\b/giu, "RabbitMQ"],
  [/(?<![A-Za-z0-9])inno\s*d\s*b\b/giu, "InnoDB"],
  [/(?<![A-Za-z0-9])read\s+view\b/giu, "ReadView"],
  [/(?<![A-Za-z0-9])thread\s+local\b/giu, "ThreadLocal"],
  [/(?<![A-Za-z0-9])web\s+socket\b/giu, "WebSocket"],
  [/(?<![A-Za-z0-9])time\s*[_\s-]\s*wait\b/giu, "TIME_WAIT"],
];

// Context-safe Chinese homophone -> Technical Term corrections for technical interviews
const HOMOPHONE_RULES = [
  [/(?:瑞格|拉格)(?=\s*(?:系统|知识库|检索|架构|流程|问答|方案|链路|落地|评估|框架))/gu, "RAG "],
  [/(?:凯\s*V|K\s*V)\s*(?:凯奇|卡奇)/giu, "KV Cache"],
  [/(?:佩奇的?\s*attention|paged\s*attention)/giu, "PagedAttention"],
  [/(?:瑞兰克|重排模型\s*re\s*rank|re\s*-\s*rank)/giu, "Rerank"],
  [/(?:克罗斯\s*encoder|cross\s+encoder)/giu, "Cross-Encoder"],
  [/(?:因拜定|因白定|embedding\s*模型)/giu, (m) => (m.toLowerCase().includes("模型") ? "Embedding 模型" : "Embedding")],
  [/(?:罗拉|洛拉)(?=\s*(?:微调|训练|权重|矩阵|低秩|参数|适配))/gu, "LoRA "],
  [/(?:托肯|头肯)(?=\s*(?:数|长度|窗口|上限|消耗|生成|切分|压缩|预算))/gu, "Token "],
  [/(?:埃真特|艾真特)(?=\s*(?:系统|框架|编排|工作流|多智能体|工具|开发|落地))/gu, "Agent "],
  [/(?:郎链|兰链|lang\s+chain)/giu, "LangChain"],
  [/(?:郎格拉夫|lang\s+graph)/giu, "LangGraph"],
  [/(?:瑞迪斯|雷迪斯)/gu, "Redis"],
  [/(?:卡夫卡)/gu, "Kafka"],
  [/(?:买\s*SQL|麦\s*SQL|my\s+sql)/giu, "MySQL"],
  [/(?:米尔武斯|milvus)/giu, "Milvus"],
  [/(?:法伊斯|faiss)/giu, "FAISS"],
  [/(?:索夫特麦克斯|soft\s+max)/giu, "Softmax"],
  [/(?:萨尔夫\s*attention|self\s+attention)/giu, "Self-Attention"],
  [/(?:特兰斯佛默|trans\s+former)/giu, "Transformer"],
  [/(?:弗莱什\s*attention|flash\s+attention)/giu, "FlashAttention"],
  [/(?:迪普斯皮德|deep\s+speed)/giu, "DeepSpeed"],
  [/(?:派\s*torch|py\s+torch)/giu, "PyTorch"],
  [/(?:刀客|多克)(?=\s*(?:容器|镜像|部署|编排|集群|Compose))/giu, "Docker "],
  [/(?:库伯内蒂斯|kuber\s*netes)/giu, "Kubernetes"],
  [/(?:衣破|伊破|e\s+poll)(?=\s*(?:多路复用|模型|机制|水平触发|边缘触发|内核|事件|红黑树))/giu, "epoll "],
  [/(?:昌킹|chunk\s*ing|枪킹)/giu, "Chunking"],
  [/B\s*加\s*树/giu, "B+树"],
  [/(?:迪普西克|深度求索)/gu, "DeepSeek"],
  [/(?:格拉夫\s*(?:瑞格|拉格|RAG))/giu, "GraphRAG"],
  [/(?:莱特\s*(?:瑞格|拉格|RAG))/giu, "LightRAG"],
  [/(?:克劳德\s*code|claude\s+code)/giu, "Claude Code"],
  [/(?:扣哒|酷达)(?=\s*(?:核函数|算子|编程|加速|显存|内核|流|线程块|版本|环境))/gu, "CUDA "],
  [/(?:特里顿)(?=\s*(?:算子|内核|推理|部署|服务|编译))/gu, "Triton "],
  [/(?:法斯特\s*API)/giu, "FastAPI"],
  [/(?:赛乐瑞)(?=\s*(?:异步|队列|任务|Worker|进程|调度))/giu, "Celery "],
  [/(?:波斯特格雷|P\s*G\s*数据库)/giu, "PostgreSQL"],
  [/(?:普罗米修斯)(?=\s*(?:监控|指标|告警|采集))/gu, "Prometheus "],
  [/(?:格拉法纳)/gu, "Grafana"],
  [/(?:洛克斯\s*D\s*B|rocks\s+d\s*b)/giu, "RocksDB"],
  [/(?:克里克\s*(?:house|豪斯)|克利克\s*(?:house|豪斯))/giu, "ClickHouse"],
  [/(?:艾斯\s*G\s*(?:郎|浪)|S\s*G\s*(?:郎|浪))/giu, "SGLang"],
  [/(?<![A-Za-z0-9])(?:阿威\s*Q|A\s+W\s+Q)(?![A-Za-z0-9])/giu, "AWQ"],
  [/(?<![A-Za-z0-9])G\s+P\s+T\s+Q(?![A-Za-z0-9])/giu, "GPTQ"],
  [/(?<![A-Za-z0-9])A\s*2\s*A(?=\s*(?:协议|通信|多智能体|Agent))/giu, (m, offset, str) => (/^\s/.test(str.slice(offset + m.length)) ? "A2A" : "A2A ")],
  [/(?:科瑟|cursor)(?=\s*(?:编辑器|IDE|Agent|规则|开发))/giu, "Cursor "],
  [/(?:切克\s*(?:pointer|波因特)|check\s+pointer)/giu, "Checkpointer"],
  [/(?:奥特\s*(?:box|博克斯)|transactional\s+out\s*box)/giu, "Transactional Outbox"],
];

const COMMON_STOP_LEXICON = new Set([
  "http", "https", "html", "json", "true", "false", "null", "void", "this", "that",
  "with", "from", "have", "your", "work", "team", "data", "code", "test", "user",
]);

const storeLexiconCache = new WeakMap();
const compiledDynamicRuleCache = new Map();

function getCompiledDynamicRule(term) {
  let entry = compiledDynamicRuleCache.get(term);
  if (entry) return entry;
  const isAllLowerSlug = term === term.toLowerCase();
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const wordRegex = new RegExp(`\\b${escaped}\\b`, "giu");
  let spacedRegex = null;
  if (/^[A-Za-z0-9]+$/.test(term) && term.length <= 14) {
    const spacedPattern = term
      .split("")
      .map((ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s*");
    spacedRegex = new RegExp(`\\b${spacedPattern}\\b`, "giu");
  }
  entry = { term, isAllLowerSlug, wordRegex, spacedRegex };
  if (compiledDynamicRuleCache.size >= 512) {
    const oldest = compiledDynamicRuleCache.keys().next().value;
    if (oldest !== undefined) compiledDynamicRuleCache.delete(oldest);
  }
  compiledDynamicRuleCache.set(term, entry);
  return entry;
}

export function extractDynamicLexiconTerms(store, interview) {
  try {
    const profileId = interview?.personalProfileId ?? store?.state?.personalLibrary?.activeProfileId ?? "";
    const wsId = interview?.workspaceId ?? "";
    const allCards = store?.state?.personalLibrary?.cards ?? [];
    const bundle = wsId ? store?.state?.workspaceMaterials?.[wsId] : null;
    const wsCards = wsId ? (store?.state?.workspaceCards?.[wsId] ?? []) : [];
    const resumeRaw = bundle?.resumeText ?? bundle?.hydrated?.resume?.rawContent ?? "";
    const jdRaw = bundle?.jobDescriptionText ?? bundle?.hydrated?.jobDescription?.rawContent ?? "";
    const firstCard = allCards[0];
    const lastCard = allCards[allCards.length - 1];
    const cardSig = `${allCards.length}:${firstCard?.id ?? ""}:${firstCard?.project ?? ""}:${lastCard?.id ?? ""}:${lastCard?.updatedAt ?? lastCard?.project ?? ""}`;
    const cacheKey = `${profileId}|${wsId}|${cardSig}|${wsCards.length}|${resumeRaw.length}:${resumeRaw.slice(0, 48)}|${jdRaw.length}:${jdRaw.slice(0, 48)}`;
    if (store && typeof store === "object") {
      const cached = storeLexiconCache.get(store);
      if (cached && cached.key === cacheKey) {
        return cached.terms;
      }
    }

    const terms = new Set();
    const cards = allCards.filter(
      (c) => (!profileId || c.profileId === profileId) && c.status !== "rejected" && c.status !== "stale",
    );
    for (const c of cards) {
      if (typeof c.project === "string" && /^[A-Za-z][A-Za-z0-9._-]{2,28}$/.test(c.project)) {
        const display = PROJECT_NAMES[c.project.toLowerCase()];
        const asciiFromDisplay = typeof display === "string"
          ? (display.match(/[A-Za-z][A-Za-z0-9._-]{2,28}/g) ?? []).find((tok) => tok.toLowerCase() === c.project.toLowerCase())
          : null;
        terms.add(asciiFromDisplay ?? c.project);
      }
      for (const tag of c.tags ?? []) {
        if (typeof tag === "string" && /^[A-Za-z][A-Za-z0-9._+-]{2,28}$/.test(tag)) {
          terms.add(tag);
        }
      }
    }
    if (wsId) {
      const snippets = [
        resumeRaw,
        jdRaw,
        ...wsCards.slice(0, 20).flatMap((card) => [card?.question ?? "", ...(card?.keywords ?? [])]),
      ].join(" ").slice(0, 16_000);
      for (const tok of snippets.match(/\b[A-Z][A-Za-z0-9_+.-]{2,24}\b/g) ?? []) {
        if (!COMMON_STOP_LEXICON.has(tok.toLowerCase()) && /[A-Z].*[a-z]|[A-Z0-9]{3,}/.test(tok)) {
          terms.add(tok);
          if (terms.size >= 48) break;
        }
      }
    }
    const list = Object.freeze([...terms]);
    for (const t of list) {
      if (t && t.length >= 3) getCompiledDynamicRule(t);
    }
    if (store && typeof store === "object") {
      storeLexiconCache.set(store, { key: cacheKey, terms: list });
    }
    return list;
  } catch {
    return [];
  }
}

export function normalizeInterviewSpeechText(rawText, dynamicTerms = []) {
  const original = String(rawText ?? "");
  if (!original.trim()) return original;

  let text = original;
  for (const [pattern, replacement] of SPACED_ACRONYM_RULES) {
    text = text.replace(pattern, replacement);
  }
  for (const [pattern, replacement] of HOMOPHONE_RULES) {
    text = text.replace(pattern, replacement);
  }

  for (const term of dynamicTerms) {
    if (!term || term.length < 3) continue;
    const { isAllLowerSlug, wordRegex, spacedRegex } = getCompiledDynamicRule(term);
    text = text.replace(wordRegex, (match) => (isAllLowerSlug && /[A-Z]/.test(match) ? match : term));
    if (spacedRegex) {
      text = text.replace(spacedRegex, (match) => (isAllLowerSlug && !/\s/.test(match) && /[A-Z]/.test(match) ? match : term));
    }
  }

  return text.replace(/\s{2,}/g, " ").trim();
}
