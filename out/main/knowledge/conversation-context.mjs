import { classifyInterviewQuestion } from "../prompts/realtime.mjs";

// Project aliases resolve references only; they never assert candidate ownership.
const aliases = {
  "atlas-agent": ["AtlasAgent", "多智能体工作台", "任务编排引擎"],
  "query-memory": ["QueryMemory", "跨会话查询", "表格状态记忆"],
  "sim-engine": ["SimEngine", "仿真数据管线"],
  "sim-policy": ["SimPolicy", "控制策略模型"],
  "prism-vision": ["PrismVision", "异常片段筛选"],
  "wind-ops": ["WindOps"],
  "iron-pet": ["Desktop Pet"],
};

const norm = (value) => String(value ?? "").toLowerCase().replace(/[\s_-]+/g, "");
const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function hasAliasMention(text, alias) {
  const rawText = String(text ?? "");
  const rawAlias = String(alias ?? "").trim();
  if (!rawAlias) return false;
  if (/^[A-Za-z0-9_.\s-]+$/u.test(rawAlias)) {
    const compactAlias = norm(rawAlias);
    if (compactAlias.length <= 5) {
      const pattern = rawAlias
        .trim()
        .split(/[\s_-]+/u)
        .map(escapeRegExp)
        .join("[\\s_-]*");
      return new RegExp(`(?<![A-Za-z0-9])${pattern}(?![A-Za-z0-9])`, "iu").test(rawText);
    }
  }
  return norm(rawText).includes(norm(rawAlias));
}

export const EXPLICIT_DEEP_DIVE_RE = /(?:再?深挖(?:一下|一点|讲讲|说说|聊聊)?|深入(?:展开|拆解|讲讲|说说|聊聊|剖析|细讲)|展开(?:细说|细讲|深入|详细|具体)(?:一下)?|详细(?:拆解|展开|剖析|讲讲底层|说说底层)|具体底层(?:是怎么|怎么实现|细节|机制|数据流)|往深(?:里|处)(?:讲|说|聊|挖))/iu;

export function isExplicitDeepDiveQuestion(question) {
  return EXPLICIT_DEEP_DIVE_RE.test(String(question ?? ""));
}

const EXPLICIT_TOPIC_RESET_RE = /^(?:(?:好[的吧]?|嗯+|行|对|那)[，,、\s]*)*(?:换(?:个|道|一题|个问题|个方向|个基础题|个话题|个项目)|先不(?:聊|说|讲)|下一个(?:问题|项目)|问(?:一)?(?:个|道)基础|考(?:一)?(?:个|道)基础|我们做(?:一)?道(?:代码|算法|编程)题)/iu;

const PURE_TEXTBOOK_OPENING_RE = /^(?:(?:那|请问|麻烦|帮我|请)[，,、\s]*)*(?:什么是|什么叫|解释一下什么是|请简述|请完整串讲(?:一下)?|请完整串联|请讲(?:一下|讲)\s*(?:MySQL|Redis|Python|TCP|HTTP|HTTPS|操作系统|Linux|JVM|Java|C\+\+)|详细讲讲\s*(?:ReAct|Plan-and-Execute|MySQL|Redis|Python|TCP|HTTP|MVCC|RAG)|写(?:二分查找|快排|快速排序|归并排序|堆排序|LRU)|请用\s*[A-Za-z0-9_+#.-]+\s*(?:完整)?(?:手写|实现|编写)|如何设计一个|怎么设计一个|怎么给一套生产级)\s*[^？?]{2,64}/iu;

const TEXTBOOK_SURVEY_CUES_RE = /(?:这(?:两|三|四|几)种主流|这些主流[^，,。？?]{1,20}(?:应该|该)?怎么选型|主流多模态视觉语言大模型|主流大模型上下文窗口|大模型本身只懂续写文本|大模型经常选错功能相近的工具|大模型号称支持\s*\d+[KM]|像\s*OpenAI\s*\/\s*Gemini|工程上(?:一般)?怎么选型(?:与结合)?[？?]?$|各自擅长与失效的场景是什么|从早期的?\s*[A-Za-z0-9\s\u4e00-\u9fa5-]{2,24}\s*到\s*(?:现代|现在的?|Advanced|Modular)|技术演进脉络是什么|生产落地上[，,]\s*为什么很多(?:一线)?团队|生产级\s*(?:RAG|Agent|MySQL|Redis|Kafka)\s*(?:系统|架构|里)|在(?:做)?(?:生产级)?\s*(?:RAG|Agent|Multi-Agent|代码智能体|MySQL|Redis|Kafka)\s*(?:系统|架构)?(?:里|时|中)[，,]|Multi-Agent\s*系统常见的|给\s*Coding\s*Agent\s*设计|Multi-Agent\s*协作时[，,]\s*如果某个子智能体)/iu;

export const asksPersonalContribution = (question) =>
  /(?:个人贡献|个人调|亲自|本人|自个儿|挑大梁|谁写|哪块是你(?:干|做|写)的|(?:你|我|作者).{0,12}(?:独立|分工)|[你我].{0,35}(?:写了|写过|写的|撸的|负责|做了|做过|承担|设计|完成|贡献|动.{0,4}手)|(?<!团队|企业|公司|大厂|业务|应用层|客户端|服务端|框架|用户|线程|协程|进程|选择|还要|还得)自己(?![手做]写轻量级|做心跳).{0,16}(?:写|负责|承担|动.{0,4}手)|一个人.{0,10}(?:写|做|设计|完成))/.test(question);

const profileQuestion = (question) =>
  /(?:简历|项目|经历(?!了)|负责|贡献|实习|自我介绍|这些系统|这篇论文|这份材料|我的资料|(?:你的|我的|个人|简历).{0,10}代码仓库|奖项|求职|应聘|[你我].{0,12}(?:做|动手|承担))/.test(question)
  || asksPersonalContribution(question);

const backgroundQuestion = (question) =>
  /(?:职业规划|个人动机|求职动机|亲身经历|转折故事|博士.{0,8}(?:规划|申请|动机)|博士研究方向.{0,12}(?:为什么|选|计划)|(?:为什么|为何|原因|决定|选择|动机|想法).{0,12}(?:读博|读研|深造|选择这个岗位)|(?:读博|读研).{0,12}(?:原因|动机|想法|选择|决定))/.test(question);

const selfIntroOrThreadQuestion = (question) =>
  /(?:介绍一下(?:你自己|自己)|自我介绍|(?:核心)?研究主线|(?:四|几)段(?:经历|工作|科研|实习).{0,16}(?:主线|串|共同点|联系))/.test(question);

// Enrollment is a source-backed resume fact; it must not use the unknown-motivation fallback.
const educationFactQuestion = (question) =>
  !/(?:字段|SQL|数据库|(?:提取|抽取|解析|识别).{0,15}(?:学历|教育背景|入学|毕业|学校)|(?:学历|教育背景|入学时间|毕业时间).{0,8}(?:列|值|缺失|为空))/i.test(question)
  && /(?:[你我].{0,12}(?:在读|就读|保研)|(?:目前|现在|已经|是否|是不是|还在).{0,16}(?:读博|读研|博士在读|在读博士|本科生|入学|就读)|(?:什么时候|哪年).{0,8}(?:入学|毕业|读博|读研)|(?:哪所|哪个).{0,6}(?:学校|大学)|(?:读博|读研|入学)(?:了)?[吗么？?]|学历|教育背景|入学时间|毕业时间|保研去向)/.test(question);

// Broad CS & AI/LLM fundamentals detector: prevents standalone technical questions
// (even when prefaced with "那..." / "再问个基础...") from falsely inheriting a prior project.
const PROJECT_ANCHOR_CUE = /(?:这个项目|该项目|这篇论文|这套(?:框架|系统|方案|架构|机制|流水线|引擎)|整套(?:框架|系统|方案|架构|流程)|(?:你们|你的).{0,14}(?:项目|系统|代码|论文|RAG|Agent|知识库|方案|模块|规则库|先验|三元组|基准|模型|实验|架构|设计|策略|流水线|引擎)|在这(?:个|篇|套|块|部分).{0,6}(?:里|中)|(?:刚才|前面|上面)(?:你|你们)?(?:说|讲|提到|提出|聊|介绍)?|(?:你|你们)(?:刚才|当时|在线上|在离线|在论文|在实验|独立提出)|既然(?:你|你们)|(?:第一|第二|第三|共同)作者|第\s*\d+(?:\.\d+)?\s*(?:页|节|章)|\d+\.\d+\s*节|表\s*\d+|图\s*\d+|论文摘要|审稿(?:人|进度|意见)|(?:消融|对照)实验)/iu;

const DEEP_DIVE_PROBE_CUE = /(?:当时|这里的|这里面|(?:配置|脚本|代码|提示词|仓库|源码)(?:里|中)|论文(?:里|中|既称|正文|摘要)|(?:消融|对照)实验|基线模型|基准模型|(?:去掉|删掉|关掉).{0,16}(?:之后|会|指标|模块|掉多少)|不加(?![单双]?引号|索引|锁\b).{0,16}(?:会|指标|模块|掉多少)|少一个.{0,12}(?:维度|模块|阶段|会)|(?:把|将)(?:现有|当前|当时|这里的|这套|你们的).{1,20}(?:换成|改成|替换成)|规则库|先验规则|抽样比例|歧义(?:帧|集合|片段)|每\s*\d+\s*帧|片段级|帧级|逐帧预测|稀疏周期抽检|专家(?:各自|输出|分数)|踩过.{0,10}坑|遇到过.{0,14}(?:最难|最大).{0,10}(?:Bug|bug|坑|问题|难点)|(?:如果)?(?:再)?给你.{0,10}(?:个月|周|时间).{0,10}(?:迭代|优化|改进)|(?:当前|目前)\s*(?:alpha|beta)\s*版本|打回重做|两路模型盲标|判分器(?:怎么|如何)|数据血缘|准入门禁|合成数据训练|外部实测数据|\bfps\b|\bauc\b|接口(?:上)?(?:是)?怎么对接|复现.{0,18}(?:耗时|踩坑|细节|调用)|断线重连.{0,14}(?:不丢|怎么保证|回放))/iu;

export const FUNDAMENTALS_TOPIC_RE = /(?:LeetCode|力扣|八股|换个话题|换一道|问个基础|基础题|原理题|TCP|UDP|HTTP|HTTPS|TLS|SSL|DNS|QUIC|WebSocket|SSE|WebRTC|Keep-?Alive|Keepalive|epoll|select|poll|三次握手|四次挥手|TIME_WAIT|CLOSE_WAIT|拥塞控制|滑动窗口|粘包|半包|强缓存|协商缓存|Cookie|Session|JWT|单点登录|两数之和|反转.{0,4}链表|合并.{0,6}链表|环形链表|LRU.{0,6}缓存|层序遍历|最近公共祖先|二分查找|旋转排序数组|Top-?K|无重复字符|单调栈|接雨水|岛屿数量|课程表|爬楼梯|零钱兑换|最长递增子序列|二叉树|红黑树|B\+树|B树|链表|跳表|哈希表|堆排序|快排|归并排序|动态规划|回溯|贪心|最短路|拓扑排序|并查集|操作系统|CPU\s*(?:和|与|vs)\s*GPU|进程.{0,6}线程|线程.{0,6}协程|进程间通信|IPC|共享内存|信号量|自旋锁|互斥锁|读写锁|乐观锁|悲观锁|CAS|死锁|银行家算法|虚拟内存|分段|分页|页表|TLB|缺页中断|页面置换|零拷贝|mmap|sendfile|硬链接|软链接|冯·?诺依曼|上下文切换|用户态|内核态|中断.{0,6}异常|MySQL|InnoDB|MyISAM|ACID|MVCC|ReadView|事务隔离|脏读|幻读|不可重复读|聚簇索引|覆盖索引|索引下推|回表|最左前缀|索引失效|慢查询|间隙锁|临键锁|Next-Key|Redo\s*Log|Undo\s*Log|Binlog|两阶段提交|主从复制|读写分离|分库分表|Redis|SDS|listpack|ziplist|RDB|AOF|混合持久化|穿透|击穿|雪崩|布隆过滤器|淘汰策略|过期策略|延迟双删|热Key|大Key|哨兵|CAP定理|BASE理论|Raft|Paxos|分布式锁|Redlock|幂等性|消息队列|Kafka|RabbitMQ|消息丢失|重复消费|消息积压|Python|CPython|PyTorch|字节码|GIL|可变对象|不可变对象|可变默认参数|LEGB|闭包|延迟绑定|装饰器|生成器|迭代器|yield|asyncio|魔术方法|__new__|__init__|MRO|上下文管理器|深拷贝|浅拷贝|引用计数|标记清除|分代回收|dataclass|namedtuple|C\+\+.{0,10}(?:虚函数|智能指针|右值|移动语义|内存泄漏)|JavaScript.{0,10}(?:事件循环|闭包|原型链|宏任务|微任务)|JVM|垃圾回收算法|RAG|Agentic\s*RAG|GraphRAG|LightRAG|Chunking|文档切割|文本切片|语义切割|父子索引|句子窗口|Query\s*Rewrite|Query\s*Transformation|HyDE|多路召回|混合检索|BM25|Rerank|Cross-Encoder|RAGAS|向量数据库|Milvus|Qdrant|PGVector|HNSW|IVF|Self-Attention|Scaled\s*Dot-Product|MultiHeadAttention|自注意力|多头注意力|Multi-Head|MHA|GQA|MQA|Decoder-only|Encoder-Decoder|KV\s*Cache|Prefix\s*Cache|Prompt\s*Caching|PagedAttention|Continuous\s*Batching|vLLM|SGLang|TGI|llama\.cpp|FlashAttention|RoPE|旋转位置编码|ALiBi|LayerNorm|RMSNorm|BatchNorm|SwiGLU|MoE|混合专家|ZeRO|FSDP|张量并行|流水线并行|序列并行|Tokenizer|分词器|BPE|Scaling\s*Law|涌现能力|Lost\s*in\s*the\s*Middle|梯度消失|梯度爆炸|过拟合|欠拟合|正则化|Dropout|交叉熵|KL散度|Softmax|Temperature|Top-?P|Top-?K|Beam\s*Search|LoRA|QLoRA|SFT|RLHF|PPO|DPO|GRPO|拒绝采样|AWQ|GPTQ|INT4|INT8|TTFT|TPOT|Goodput|AI\s*Agent|Autonomous\s*Agent|Multi-Agent|Coding\s*Agent|Agent\s*Loop|Agent\s*的记忆|ReAct|Plan-and-Execute|Reflection|Function\s*Calling|Tool\s*Calling|Tool\s*Use|Tool\s*Routing|LLM\s*Gateway|大模型网关|MCP|Model\s*Context\s*Protocol|A2A协议|Agent\s*Skill|Agent\s*Harness|Harness\s*Engineering|Loop\s*Engineering|LangChain|LangGraph|LlamaIndex|Deep\s*Research|Vibe\s*Coding|Spec.{0,6}驱动|Claude\s*Code|git\s*diff|LLaVA|Qwen-VL|InternVL|多模态|大语言模型|ViT|预训练|微调|量化|蒸馏)/i;

const GENERIC_OVERLAP_STOPWORDS_RE = /(?:请问|为什么|为何|怎么(?:样|办|做|搞)?|如何|怎样|什么(?:样|意思|问题|区别|影响|原因)?|哪(?:个|些|块|里|种|部分)|是不是|会不会|能不能|能否|可不可以|有没有|是否|如果|假如|要是|或者|还是|以及|同时|另外|而且|并且|但是|不过|因为|所以|通过|基于|使用|采用|进行|实现|设计|处理|解决|优化|保证|避免|防止|支持|系统|模型|算法|方法|方案|技术|问题|结果|效果|性能|数据|过程|阶段|模块|部分|一下|当时|一般|通常|具体|详细|简单|里面|其中|这个|那个|你们|我们|咱们|你的|你|我|它|吗|么|呢|啊|吧|的|了|是|在|和|与|跟|把|被|对|从|到)/gu;

function extractDomainContinuityTerms(text) {
  const cleaned = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(\d),(?=\d{3}(?:,\d{3})*(?!\d))/gu, "$1")
    .replace(GENERIC_OVERLAP_STOPWORDS_RE, " ");
  const terms = new Set();
  for (const tok of cleaned.match(/[a-z0-9][a-z0-9_+.#-]{1,28}/gu) ?? []) {
    const trimmed = tok.replace(/^[._-]+|[._-]+$/gu, "");
    if (trimmed.length >= 2) terms.add(trimmed);
  }
  for (const seq of cleaned.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (seq.length === 2) {
      terms.add(seq);
      continue;
    }
    for (let i = 0; i < seq.length - 1; i += 1) {
      terms.add(seq.slice(i, i + 2));
    }
  }
  return terms;
}

function buildPriorConversationTurns(answers = []) {
  const turns = [];
  for (let i = 0; i < answers.length; i += 1) {
    const msg = answers[i];
    if (!msg || msg.role !== "user" || !msg.content) continue;
    const next = answers[i + 1];
    const assistantContent = next?.role === "assistant" && typeof next.content === "string" ? next.content : "";
    const savedProjects = Array.isArray(msg.projects)
      ? msg.projects
      : (Array.isArray(next?.projects) ? next.projects : []);
    turns.push({ user: String(msg.content), assistant: assistantContent, projects: savedProjects });
  }
  return turns.slice(-10);
}

const GENERIC_BAGU_DOMAIN_TERMS = new Set([
  "ai", "llm", "llms", "rag", "agent", "agents", "vlm", "vit", "sql", "api", "pdf", "json", "http", "https",
  "tcp", "udp", "redis", "mysql", "kafka", "python", "java", "cpp", "rust", "golang", "mcp", "sft", "dpo",
  "ppo", "grpo", "rlhf", "lora", "qlora", "bm25", "hnsw", "ivf", "milvus", "qdrant", "vllm", "sglang",
  "大模", "语言", "言模", "智能", "能体", "多智", "检索", "索增", "增强", "生成", "向量", "量数", "数据", "据库",
  "上下", "下文", "工作", "作流", "离线", "在线", "线上", "生产", "产级", "工程", "架构", "并发", "高并", "延迟",
  "吞吐", "瓶颈", "容错", "降级", "兜底", "重试", "熔断", "限流", "缓存", "持久", "久化", "一致", "致性", "事务",
  "隔离", "死锁", "乐观", "观锁", "悲观", "幂等", "消息", "队列", "注意", "意力", "预训", "训练", "微调", "推理",
  "量化", "蒸馏", "多模", "模态", "幻觉", "召回", "回率", "分块", "切片", "索引", "评估", "指标", "工具", "调用",
  "记忆", "短期", "长期", "框架", "选型", "对比", "区别", "核心", "底层", "原理", "场景", "业务", "团队", "主流",
]);

const PUBLIC_TECH_SYMBOLS = new Set([
  "multi-head", "multi-agent", "cross-encoder", "plan-and-execute", "self-attention", "decoder-only",
  "encoder-decoder", "model-context", "next-key", "time_wait", "close_wait", "__init__", "__new__",
  "keep-alive", "utf-8", "sha-256", "aes-256", "varchar", "bigint", "innodb", "myisam", "mvcc", "readview",
  "listpack", "ziplist", "skiplist", "redlock", "cpython", "pytorch", "nn.module", "torch.nn", "llama.cpp",
  "qwen-vl", "qwen2-vl", "qwen2.5-vl", "llava", "internvl", "self-rag", "graphrag", "lightrag", "ragas",
  "langchain", "langgraph", "llamaindex", "flashattention", "pagedattention", "rmsnorm", "layernorm",
  "batchnorm", "swiglu", "multiheadattention", "zero", "fsdp", "nvlink", "pcie", "epoll", "kqueue",
  "select", "update", "insert", "delete", "where", "limit", "explain", "group", "order", "index", "table",
  "create", "alter", "drop", "list", "tuple", "dict", "try", "except", "finally", "return", "async", "await",
  "fp16", "bf16", "fp32", "fp8", "w8a8", "w4a16", "smoothquant", "schema", "decomposition",
  "post", "get", "put", "patch", "head", "openai", "gemini", "lost-in-the-middle", "planner", "worker", "reviewer",
]);

function isGenericCodeSymbol(tok) {
  const lower = String(tok ?? "").toLowerCase();
  if (!lower || GENERIC_BAGU_DOMAIN_TERMS.has(lower) || PUBLIC_TECH_SYMBOLS.has(lower)) return true;
  if (/^__[a-z0-9_]+__$/i.test(lower)) return true;
  return FUNDAMENTALS_TOPIC_RE.test(tok);
}

function extractSpecificCodeSymbols(text) {
  const raw = String(text ?? "");
  const symbols = new Map();
  for (const m of raw.matchAll(/`([A-Za-z_][A-Za-z0-9_.:-]{2,48})`/gu)) {
    if (!isGenericCodeSymbol(m[1])) {
      const hasStrongShape = m[1].includes("_") || m[1].includes(".") || /[a-z][A-Z]/.test(m[1]);
      symbols.set(m[1].toLowerCase(), hasStrongShape || symbols.get(m[1].toLowerCase()) === true);
    }
  }
  for (const tok of raw.match(/[A-Za-z_][A-Za-z0-9_.-]{2,48}/gu) ?? []) {
    const isCamel = /[a-z][A-Z]/.test(tok);
    const hasCodeShape = tok.includes("_")
      || tok.includes(".")
      || isCamel
      || /^[A-Z][A-Z0-9_]{3,}$/.test(tok)
      || (tok.includes("-") && /[A-Z]/.test(tok) && tok.length >= 6);
    if (hasCodeShape && !isGenericCodeSymbol(tok)) {
      const hasStrongShape = tok.includes("_") || tok.includes(".") || (isCamel && tok.length >= 8);
      const lower = tok.toLowerCase();
      symbols.set(lower, hasStrongShape || symbols.get(lower) === true);
    }
  }
  return symbols;
}

function containsCodeSymbol(haystackLower, sym) {
  if (!haystackLower || !sym) return false;
  if (sym.length >= 6 || sym.includes("_") || sym.includes(".")) {
    return haystackLower.includes(sym);
  }
  return new RegExp(`(?<![a-z0-9_])${escapeRegExp(sym)}(?![a-z0-9_])`, "i").test(haystackLower);
}

function matchesActiveProjectCards(question, activeCards = []) {
  if (!Array.isArray(activeCards) || !activeCards.length) return false;
  const qSymbols = extractSpecificCodeSymbols(question);
  if (qSymbols.size > 0) {
    for (const card of activeCards) {
      const headerHay = `${card.title ?? ""} ${card.question ?? ""} ${(card.aliases ?? []).join(" ")} ${(card.followUps ?? []).join(" ")}`.toLowerCase();
      for (const [sym, checkAnswer] of qSymbols) {
        if (containsCodeSymbol(headerHay, sym)) return true;
        if (checkAnswer && containsCodeSymbol(String(card.answer ?? "").toLowerCase(), sym)) {
          return true;
        }
      }
    }
  }
  const qTerms = extractDomainContinuityTerms(question);
  if (qTerms.size < 2) return false;
  for (const card of activeCards) {
    for (const phrase of [...(card.followUps ?? []), card.question ?? "", ...(card.aliases ?? [])]) {
      if (!phrase) continue;
      const pTerms = extractDomainContinuityTerms(phrase);
      if (pTerms.size < 2) continue;
      let hits = 0;
      let specificHits = 0;
      for (const t of qTerms) {
        if (pTerms.has(t)) {
          hits += 1;
          if (!GENERIC_BAGU_DOMAIN_TERMS.has(t)) specificHits += 1;
        }
      }
      const qCov = hits / qTerms.size;
      const pCov = hits / pTerms.size;
      if (specificHits >= 2 && hits >= 3 && (qCov >= 0.48 || pCov >= 0.55)) {
        return true;
      }
    }
  }
  return false;
}

function sharesActiveProjectDomain(question, turn, activeCards = []) {
  if (matchesActiveProjectCards(question, activeCards)) return true;
  if (!turn) return false;
  const referenceText = `${turn.user ?? ""}\n${turn.assistant ?? ""}`;
  if (!referenceText.trim()) return false;
  const qSymbols = extractSpecificCodeSymbols(question);
  if (qSymbols.size > 0) {
    const refLower = referenceText.toLowerCase();
    for (const [sym] of qSymbols) {
      if (containsCodeSymbol(refLower, sym)) return true;
    }
  }
  const qTerms = extractDomainContinuityTerms(question);
  if (qTerms.size < 2) return false;
  const refTerms = extractDomainContinuityTerms(referenceText);
  let specificHits = 0;
  let strongTechHit = false;
  for (const term of qTerms) {
    if (GENERIC_BAGU_DOMAIN_TERMS.has(term)) continue;
    if (refTerms.has(term)) {
      specificHits += 1;
      if (/^[a-z0-9_+.#-]+$/iu.test(term) && term.length >= 4) strongTechHit = true;
    }
  }
  if (FUNDAMENTALS_TOPIC_RE.test(question)) {
    return (strongTechHit && specificHits >= 2) || (specificHits >= 3 && specificHits / qTerms.size >= 0.28);
  }
  return (specificHits >= 2 && (specificHits / qTerms.size >= 0.22 || specificHits >= 4)) || (strongTechHit && specificHits >= 2);
}

export function isStandaloneFundamentalsQuestion(question) {
  const text = String(question ?? "");
  if (EXPLICIT_TOPIC_RESET_RE.test(text)) return FUNDAMENTALS_TOPIC_RE.test(text);
  const referentialDeepDive = isExplicitDeepDiveQuestion(text)
    && (/(?:这块|这部分|这里|刚才|前面|上面|这个|那个|你们|你的|项目|系统|模块|方案)/.test(text) || !FUNDAMENTALS_TOPIC_RE.test(text));
  if (PROJECT_ANCHOR_CUE.test(text) || referentialDeepDive || asksPersonalContribution(text)) {
    return false;
  }
  return FUNDAMENTALS_TOPIC_RE.test(text);
}

export function resolveConversationContext(question, interview, projects = [], options = {}) {
  const catalog = [...new Set(projects)].filter((p) => p && p !== "profile");
  const mentions = (text) => catalog.filter((p) => [p, ...(aliases[p] ?? [])].some((a) => hasAliasMention(text, a)));
  const explicit = mentions(question);
  const preferredProjects = Array.isArray(options?.preferredProjects)
    ? [...new Set(options.preferredProjects)].filter((p) => catalog.includes(p))
    : (typeof options?.preferredProject === "string" && catalog.includes(options.preferredProject)
        ? [options.preferredProject]
        : []);

  // SimPolicy names both the whole research work and its policy. The data-engine
  // topic remains separately searchable, but is never a second resume project.
  if (
    explicit.includes("sim-policy")
    && catalog.includes("sim-engine")
    && !explicit.includes("sim-engine")
    && /(?:整体|全貌|组成|包括|包含|哪几部分|数据生成|数据引擎|简单介绍|一句话|做的是什么|给谁用)/.test(question)
  ) {
    explicit.push("sim-engine");
  }

  const priorTurns = buildPriorConversationTurns(interview?.answers ?? []);
  const prior = priorTurns.map((t) => ({ content: t.user }));
  const latestTurn = priorTurns.at(-1) ?? null;
  const resolveTurnConcreteProjects = (turn) => {
    if (!turn) return [];
    const saved = (turn.projects ?? []).filter((p) => catalog.includes(p));
    if (saved.length) return saved;
    const fromUser = mentions(turn.user);
    if (fromUser.length) return fromUser;
    if (turn.assistant && !EXPLICIT_TOPIC_RESET_RE.test(turn.user) && !PURE_TEXTBOOK_OPENING_RE.test(turn.user)) {
      const fromAssistant = mentions(turn.assistant);
      if (fromAssistant.length >= 1 && fromAssistant.length <= 2) return fromAssistant;
    }
    return [];
  };
  let latestTurnConcreteProjects = [];
  for (let i = priorTurns.length - 1; i >= 0; i -= 1) {
    const turn = priorTurns[i];
    const concrete = resolveTurnConcreteProjects(turn);
    if (concrete.length) {
      latestTurnConcreteProjects = concrete;
      break;
    }
    if (
      EXPLICIT_TOPIC_RESET_RE.test(turn.user)
      || PURE_TEXTBOOK_OPENING_RE.test(turn.user)
      || isStandaloneFundamentalsQuestion(turn.user)
    ) {
      break;
    }
    if (i < priorTurns.length - 1) break;
  }

  const topicReset = EXPLICIT_TOPIC_RESET_RE.test(question);
  const referentialDeepDive = isExplicitDeepDiveQuestion(question)
    && (/(?:这块|这部分|这里|刚才|前面|上面|这个|那个|你们|你的|项目|系统|模块|方案)/.test(question) || !FUNDAMENTALS_TOPIC_RE.test(question));
  const hasStrongProjectAnchor = PROJECT_ANCHOR_CUE.test(question) || referentialDeepDive || asksPersonalContribution(question);
  const pureTextbook = !hasStrongProjectAnchor && (
    PURE_TEXTBOOK_OPENING_RE.test(question)
    || TEXTBOOK_SURVEY_CUES_RE.test(question)
    || classifyInterviewQuestion(question) === "algorithm"
  );
  const suppliedProjectCards = Array.isArray(options?.projectCards) ? options.projectCards : [];
  const activeProjectCards = latestTurnConcreteProjects.length && suppliedProjectCards.length
    ? suppliedProjectCards.filter((c) => c && latestTurnConcreteProjects.includes(c.project))
    : [];
  const activeProjectDeepDive = !topicReset
    && !pureTextbook
    && !explicit.length
    && (
      preferredProjects.length > 0
      || (
        latestTurnConcreteProjects.length > 0
        && (
          hasStrongProjectAnchor
          || DEEP_DIVE_PROBE_CUE.test(question)
          || sharesActiveProjectDomain(question, latestTurn, activeProjectCards)
        )
      )
    );

  const personalBackground = backgroundQuestion(question);
  const personalEducation = educationFactQuestion(question)
    && (!explicit.length || /(?:[你我].{0,18}(?:在读|就读|入学|毕业|保研|读博|读研)|(?:你的|我的).{0,6}(?:学历|教育背景|学校))/.test(question));
  const genericAdvice = !explicit.length
    && !asksPersonalContribution(question)
    && /(?:面试|回答|沟通|口述\s*表达|面试.{0,8}表达).{0,40}(?:怎么|怎样|如何|技巧)|(?:怎么|怎样|如何).{0,30}(?:面试|回答|跟面试官|在面试.{0,8}表达|口述表达)|没做过的技术/.test(question)
    && !/(?:这个项目|该项目|刚才|上面|前面|我的经历|我的贡献)/.test(question);

  const fundamentalsStandalone = !explicit.length && !activeProjectDeepDive && (pureTextbook || isStandaloneFundamentalsQuestion(question));
  const personalSelfIntro = selfIntroOrThreadQuestion(question) && projects.includes("profile");
  const standalone = topicReset || (!explicit.length && pureTextbook) || genericAdvice || personalBackground || personalEducation || personalSelfIntro || fundamentalsStandalone;
  const anaphoricCue = /(?:刚才|上面|前面|它|这个|那个|这块|这部分|这里|其中|这条|那条|那加|那倒|那遇|那要是|那如果|假如|这些|分别|相比|比较|区别|跟.+比|当时你们|你们(?:当时|线上|项目|系统|是怎么|是咋|怎么|咋|为什么)|(?:在这|在里|在其)(?:里|面|中))/;
  const referential = !topicReset && (
    activeProjectDeepDive
    || anaphoricCue.test(question)
    || PROJECT_ANCHOR_CUE.test(question)
    || DEEP_DIVE_PROBE_CUE.test(question)
    || isExplicitDeepDiveQuestion(question)
    || /^那/.test(question)
    || (asksPersonalContribution(question) && (/(?:里面|其中|这块|这部分|这里|当时)/.test(question) || latestTurnConcreteProjects.length > 0))
  );

  let inherited = [];
  let anchor = "";
  if (!standalone && preferredProjects.length > 0 && !explicit.length) {
    inherited = preferredProjects;
    anchor = latestTurn ? String(latestTurn.user).slice(0, 280) : "";
  } else if (!standalone && referential && (explicit.length === 0 || (explicit.length === 1 && /(?:刚才|上面|前面|跟它|和它|与它|比它|相比刚才|^和.+比)/.test(question)))) {
    for (let i = priorTurns.length - 1; i >= 0; i--) {
      const userText = priorTurns[i].user;
      const concrete = resolveTurnConcreteProjects(priorTurns[i]);
      if (concrete.length) {
        inherited = concrete;
        anchor = String(userText).slice(0, 280);
        break;
      }
      if (projects.includes("profile") && profileQuestion(userText)) {
        inherited = ["profile"];
        anchor = String(userText).slice(0, 280);
        break;
      }
      // A self-contained intervening topic ends the older project thread.
      const priorCont = anaphoricCue.test(userText)
        || PROJECT_ANCHOR_CUE.test(userText)
        || DEEP_DIVE_PROBE_CUE.test(userText)
        || isExplicitDeepDiveQuestion(userText)
        || /^那/.test(userText);
      if (
        !priorCont
        || EXPLICIT_TOPIC_RESET_RE.test(userText)
        || PURE_TEXTBOOK_OPENING_RE.test(userText)
        || isStandaloneFundamentalsQuestion(userText)
      ) {
        break;
      }
    }
  }

  // Composite project continuity: SimPolicy and SimEngine are two modules of the same research work.
  if (
    explicit.length === 1
    && explicit[0] === "sim-engine"
    && latestTurnConcreteProjects.includes("sim-policy")
    && catalog.includes("sim-policy")
    && /(?:从零训练|策略|真机|混入|只靠|动作|VLA)/i.test(question)
  ) {
    explicit.unshift("sim-policy");
  } else if (
    explicit.length === 1
    && explicit[0] === "sim-policy"
    && latestTurnConcreteProjects.includes("sim-engine")
    && catalog.includes("sim-engine")
    && /(?:这\s*\d+\s*路|标注|状态机合成|合成数据|下游|下游任务)/i.test(question)
  ) {
    explicit.unshift("sim-engine");
  }

  const selected = personalBackground || personalEducation || personalSelfIntro
    ? (projects.includes("profile") ? ["profile"] : [])
    : explicit.length && !referential
      ? explicit
      : [...new Set([...explicit, ...inherited])];

  if (!selected.length && !standalone && projects.includes("profile") && profileQuestion(question)) {
    selected.push("profile");
  }

  let questionType = classifyInterviewQuestion(question);
  if (!selected.length && !standalone && questionType === "technical" && referential && classifyInterviewQuestion(prior.at(-1)?.content) === "algorithm") {
    questionType = "algorithm";
  }

  // Unresolved scope must never receive a candidate identity for unconstrained
  // first-person generation. Generic teaching is safe; invented biography is not.
  const generalKnowledge = !selected.length && (
    genericAdvice
    || fundamentalsStandalone
    || (!profileQuestion(question) && (catalog.length > 0 || questionType === "algorithm" || /(?:数据结构|数组|Redis|数据库|计算机网络|深度学习|大模型|机器学习)/i.test(question)))
  );

  return {
    projects: selected,
    anchor: !explicit.length ? anchor : "",
    questionType,
    generalKnowledge,
    personalBackground,
    explicitDeepDive: isExplicitDeepDiveQuestion(question),
    query: selected.length
      ? `${selected.join(" ")} ${question}${!explicit.length && anchor ? `\n前问：${anchor}` : ""}`
      : question,
    note: selected.length
      ? `本轮知识主题：${selected.join("、")}。${selected.some((p) => ["sim-policy", "sim-engine"].includes(p)) ? "SimPolicy整体工作包含SimEngine数据管线、SimDataset和SimPolicy策略模型；这些是同一项目内的组成部分，不能列成独立项目或重复计算个人经历。" : ""}${!explicit.length && anchor ? `相关前问：${anchor}` : ""}只用于理解问题，不证明事实或个人贡献。`
      : "",
  };
}

export function mergeProjectRetrieval(results, projectIds, limit = 12) {
  const lists = results.map((r, i) => {
    const documents = new Map();
    for (const c of r?.citations ?? []) {
      if (projectIds[i] && c.curatedAnswer?.project !== projectIds[i] && !String(c.documentName ?? "").toLowerCase().startsWith(`${projectIds[i].toLowerCase()} ·`)) continue;
      const previous = documents.get(c.documentId);
      if (!previous || (!previous.curatedAnswer && c.curatedAnswer)) {
        documents.set(c.documentId, {
          ...c,
          semanticScore: Math.max(previous?.semanticScore ?? 0, c.semanticScore ?? 0) || null,
          ...(Math.max(previous?.aliasSemanticScore ?? 0, c.aliasSemanticScore ?? 0) > 0
            ? { aliasSemanticScore: Math.max(previous?.aliasSemanticScore ?? 0, c.aliasSemanticScore ?? 0) }
            : {}),
        });
      } else {
        if ((c.semanticScore ?? 0) > (previous.semanticScore ?? 0)) {
          previous.semanticScore = c.semanticScore;
        }
        if ((c.aliasSemanticScore ?? 0) > (previous.aliasSemanticScore ?? 0)) {
          previous.aliasSemanticScore = c.aliasSemanticScore;
        }
      }
    }
    return [...documents.values()];
  });
  const seen = new Set();
  const citations = [];
  for (let row = 0; row < limit; row++) {
    for (const list of lists) {
      const c = list[row];
      if (!c || seen.has(c.documentId)) continue;
      seen.add(c.documentId);
      citations.push(c);
      if (citations.length === limit) return { ...results[0], citations };
    }
  }
  return { ...results[0], citations };
}
