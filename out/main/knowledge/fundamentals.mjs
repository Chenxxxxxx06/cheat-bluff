// Audited CS, 2026 LLM/RAG/Agent & Algorithm instant cards.
// Written in authentic Xiaolin Note (小林面试笔记) & KamaCoder (卡码笔记) spoken engineer style:
// Pain-point contrast -> plain-language mechanism -> real production trade-off (<3ms local response).
import { splitQuestionParts } from "./question-parts.mjs";

function pickVariant(variants, answerLength = "standard", isBriefPrompt = false) {
  if (isBriefPrompt || answerLength === "quick") return variants.quick;
  if (answerLength === "deep" && variants.deep) return variants.deep;
  return variants.standard;
}

export function buildFundamentalsResponse(question, context, answerLength = "standard") {
  const parts = splitQuestionParts(question);
  const text = String(question ?? "");
  const isRagUpdateCompound = parts.length === 2 && /RAG/i.test(text) && /(?:更新|增量|同步|变了)/.test(text);
  if (parts.length > 1 && !isRagUpdateCompound) return null;
  if (!context?.generalKnowledge) return null;
  const brief = /(?:两句|一句|简短|简单说说|一句话)/.test(text);

  // 1. TCP 三次握手
  if (
    /(?:TCP|三次握手)/i.test(text)
    && /(?:作用|为什么|为何|流程|两句|简短)/.test(text)
    && (answerLength === "quick" || brief)
    && !/(?:丢|重传|同时打开|TLS|HTTPS|QUIC|拥塞|四次|两次|状态|实现过)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["rfc9293-section3.5"],
      followUps: [
        "为什么 TCP 挥手需要四次而不能合并成三次？TIME_WAIT 等 2MSL 有什么用？",
        "HTTPS 在 TCP 三次握手之后是怎么做 TLS 密钥协商的？",
      ],
      text: "主要是让双方同步各自的起始序列号并确认收发正常，同时拦住网络里滞留的旧重复连接请求。流程就是客户端发 SYN，服务端合并回 SYN+ACK，客户端再回 ACK。",
    };
  }
  if (
    /(?:TCP|三次握手)/i.test(text)
    && /(?:为什么|为何|三次|两次|第三次|握手流程)/i.test(text)
    && !/(?:TLS|HTTPS|QUIC|拥塞|四次挥手|代码实现|写.{0,4}协议栈)/i.test(text)
  ) {
    const asksImpl = /实现过|写过/.test(text);
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["rfc9293-section3.5"],
      followUps: [
        "为什么 TCP 四次挥手不能合并成三次？主动关闭方 TIME_WAIT 等 2MSL 有什么作用？",
        "HTTPS 的 TLS 握手为什么混用非对称加密和对称加密？",
      ],
      text: [
        "如果是两次握手，万一客户端早先发出的一个旧 SYN 在网络里卡住了，等超时重连都结束了才送到服务端，服务端一回确认就直接建连干等数据，白白浪费资源。三次握手的核心就是让双方都同步好初始序列号，并且能拦住这种过期的历史连接请求。",
        "具体走法很清晰：客户端发 SYN；服务端收到后把自己的 SYN 和对客户端的 ACK 合并成一个 SYN+ACK 发回来，所以不用拆成四步；最后客户端回 ACK 确认。这里有个常考细节别说反了：如果第三次 ACK 在路上丢了，客户端发完 ACK 其实已经进了 ESTABLISHED，而服务端没收到合法 ACK 前还停在 SYN-RECEIVED 状态等待重传（标准状态流转见 RFC 9293 §3.5）。",
        asksImpl ? "这块主要是从网络原理和 RFC 9293 规范层面理解它的状态机，我自己并没有亲手写过底层 TCP 协议栈。" : "",
      ].filter(Boolean).join("\n\n"),
    };
  }

  // 2. TCP 四次挥手 & TIME_WAIT
  if (
    /(?:四次挥手|TIME_WAIT)/i.test(text)
    && /(?:为什么|为何|作用|过程|流程|2MSL)/i.test(text)
    && !/(?:三次握手|代码|抓包|调优参数)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["rfc9293-close-timewait"],
      followUps: [
        "服务端出现大量 CLOSE_WAIT 和大量 TIME_WAIT 分别是什么原因导致的？",
        "TCP 三次握手为什么不能简化成两次？",
      ],
      text: pickVariant({
        quick: "因为 TCP 是全双工的，收到对方 FIN 只代表对方不发数据了，但自己手头可能还有没发完的数据，所以先回个 ACK，等发完了再发自己的 FIN，自然就拆成了四步。主动关闭方留 2MSL 的 TIME_WAIT，一是为了兜底最后一个 ACK 丢包重传，二是等网络里残留的旧报文彻底过期。",
        standard: "握手能合并成三次，但挥手得四次，根本原因在于 TCP 是全双工的。主动关闭方发来 FIN，只说明它那边没数据要发了；被动方收到后得先回个 ACK 稳住对方，但自己缓冲区里可能还有没发完的响应，等全部发完了才能再发自己的 FIN，最后主动方回 ACK，所以中间两步没法合并。\n\n至于主动关闭方为什么要进 TIME_WAIT 等 2MSL，工程上主要是防两件事：第一，万一最后那个 ACK 丢了，对端重发 FIN 过来还能接住重回 ACK，不至于让对端一直卡在 LAST-ACK；第二，让这趟连接在路由里滞留的旧数据包全部自然消亡，避免后面复用了相同端口的新连接收到脏数据。",
      }, answerLength, brief),
    };
  }

  // 3. 进程、线程与协程
  if (
    /进程/.test(text)
    && /线程/.test(text)
    && /(?:区别|不同|对比|怎么理解|是什么)/.test(text)
    && !/(?:通信方式|IPC|代码|Python|Java|Go)/i.test(text)
  ) {
    const withCoroutine = /协程/.test(text);
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["os-process-thread-fundamentals"],
      followUps: [
        "进程间通信（IPC）有哪些常见方式，为什么共享内存最快？",
        "select、poll 和 epoll 的底层差异是什么？",
      ],
      text: pickVariant({
        quick: `一句话区分：进程是操作系统分内存、分资源的单位，各自地址空间隔离，稳但切换重；线程是 CPU 调度的单位，同一个进程里的线程共享堆内存，通信快但得管好并发锁。${withCoroutine ? "协程更进一步，直接在用户态自己调度切换，连进内核的开销都省了，特别适合高并发网络 I/O。" : ""}`,
        standard: `其实顺着「资源怎么分、切换有多重」就很好记。进程是系统分配资源的最小单位，每个进程有自己独立的虚拟地址空间和页表，一个挂了通常不影响别人，但代价是进程切换得进内核刷页表缓冲（TLB），开销大。\n\n线程则是 CPU 调度的最小单位，同属一个进程的线程共享堆内存和文件句柄，自己只留独立的栈和寄存器，切起来轻得多，不过多线程改同一块内存必须加锁防竞争。${withCoroutine ? "\n\n协程说白了就是『用户态的轻量线程』，内核根本感知不到它，由语言运行时在几个线程上趁着等网络或磁盘 I/O 的空档飞快切栈，几万个并发协程内存占用也很小，所以做大模型网关或高并发微服务时特别好用。" : ""}`,
      }, answerLength, brief),
    };
  }

  // 4. Redis 缓存穿透、击穿、雪崩
  if (
    /缓存/.test(text)
    && /穿透/.test(text)
    && /击穿/.test(text)
    && /雪崩/.test(text)
    && !/(?:代码|具体项目)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["cache-hazards-fundamentals"],
      followUps: [
        "布隆过滤器为什么不能直接删除元素，误判率受什么影响？",
        "Redis 持久化 RDB 和 AOF 混合持久化是怎么配合的？",
      ],
      text: pickVariant({
        quick: "这三个词看「打穿的是什么」就不会混：穿透是查一条压根不存在的数据，缓存和库里都没有，每次都直穿到底，一般用布隆过滤器或空值短缓存拦住；击穿是某一个超级热点 Key 突然过期，瞬间全挤去查库，用互斥锁或逻辑永不过期解；雪崩是大片 Key 同一时间集体过期或者 Redis 挂了，给 TTL 加随机抖动再配集群高可用和限流兜底。",
        standard: "这三兄弟本质都是流量没被 Redis 挡住、全砸到了数据库上，但触发原因完全不一样：\n\n缓存穿透是恶意的或者拼错的请求一直在查根本不存在的 ID，缓存不中、查库也没有，所以也没法回写缓存。工程上先在入口做参数合法性校验，再给空结果缓存个几十秒短 TTL，量大就直接前置布隆过滤器拦掉。\n\n缓存击穿针对的是某一个极高并发的热点 Key（比如秒杀商品），它过期的那一毫秒成千上万个请求同时穿透去查库。常规做法是抢互斥锁，只放一个线程去查库回填，或者干脆物理上不设过期、改存逻辑过期时间由后台线程异步刷新。\n\n缓存雪崩则是大批 Key 定了同一个过期时间集体失效，或者 Redis 节点宕机。解法就是给基础过期时间加上几分钟随机打散，底层配好主从哨兵或 Cluster，最坏情况用熔断限流保住数据库不崩。",
      }, answerLength, brief),
    };
  }

  // 5. MySQL MVCC 原理
  if (
    /MVCC/i.test(text)
    && /(?:是什么|原理|怎么实现|如何实现|作用|幻读)/.test(text)
    && !/(?:源码文件|PostgreSQL|Oracle)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["mysql-innodb-mvcc"],
      followUps: [
        "MySQL 在可重复读（RR）下靠 MVCC 就彻底解决幻读了吗？当前读怎么加临键锁？",
        "InnoDB 聚簇索引和二级索引有什么区别，什么是回表和覆盖索引？",
      ],
      text: pickVariant({
        quick: "MVCC 就是多版本并发控制，核心目的是让读写互不阻塞。InnoDB 靠三样东西配合实现：每行数据隐藏的事务 ID 与回滚指针、串成历史版本链的 Undo Log，以及快照读时生成的 ReadView，通过比对事务 ID 判断哪个历史版本对当前事务可见。",
        standard: "如果普通读写都靠加锁互斥，数据库并发吞吐直接就掉下来了。InnoDB 做 MVCC 的核心思路是给数据保留历史版本链，让普通的 SELECT 走『快照读』不用等写锁。\n\n底层靠三块拼起来：第一，每行记录背后藏了最近修改它的 `trx_id` 和指向上一版的 `roll_pointer`；第二，每次更新前把旧值记进 Undo Log，串成一条能往回找的版本链；第三，事务执行普通查询时拍一张叫 ReadView 的活跃事务快照，顺着版本链往回比对事务号，找到第一个对自己已提交可见的版本返回。读已提交（RC）每次查询都重新拍一张 ReadView，而可重复读（RR）全程复用第一次拍的那张，所以两次读出来结果一致。",
      }, answerLength, brief),
    };
  }

  // 6. RAG 知识库动态与持续更新（小林面试笔记同款）
  if (
    /RAG/i.test(text)
    && /(?:更新|增量|同步|变了)/.test(text)
    && !/(?:具体项目代码)/.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["xiaolin-rag-dynamic-update"],
      followUps: [
        "RAG 文档切分（Chunking）怎么平衡检索精度与上下文完整度？",
        "为什么生产级 RAG 要用 BM25 + 向量混合检索再加 Rerank 重排？",
      ],
      text: pickVariant({
        quick: "核心难点在于普通数据库改一行直接 UPDATE 就行，但 RAG 里一篇文档对应几十上百个 chunk，是一对多的关系；文档改几句切分边界全变了，没法局部打补丁。所以生产上通用的做法是「变更感知 + 先删后增」：给文档算内容 hash 或接 Kafka 事件，一旦变了就按 document_id 把旧向量全清掉，再重新切分入库。",
        standard: "很多人做 Demo 时觉得只改了文档一段话，找到那个 chunk 更新向量就行了，但这在线上根本跑不通。因为普通数据库记录之间独立，改一条直接 UPDATE；而 RAG 里一篇长文档会被切成几十上百个 chunk，是一对多的映射。中间增删几句话，后面切分边界全跟着移位，旧 chunk 和新 chunk 根本没法一一对应。\n\n所以工程上最稳妥的标准解法是「变更检测 + 先删后增」：先通过内容 SHA-256 哈希轮询（或者高实时场景接 CMS 的 Webhook / Kafka 消息队列）感知哪篇文档变了；入库时每个 chunk 的元数据都强绑定 `document_id`，一旦检测到修改，先把这篇文档名下旧的 chunk 全部删干净，再拿新文档重新切片、算 Embedding 写进去。如果遇到大规模全量换库，再配合双索引蓝绿切换，避免线上查到一半空数据。",
      }, answerLength, brief),
    };
  }

  // 7. RAG Chunking 文档切分策略与语义截断
  if (
    /(?:Chunking|切分|切片|切割)/i.test(text)
    && /(?:RAG|文档|语义|策略|粒度|大小)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["rag-chunking-strategies"],
      text: pickVariant({
        quick: "切太碎会丢上下文、切太大又会掺杂噪音稀释向量语义。工程上一般先按 Markdown 标题、段落、句号做递归语义切分，设 300 到 600 token 左右并留 10%～15% 的重叠窗口（Overlap）防断句；如果要兼顾精准检索和完整上下文，再上「小块检索、大块（父文档）喂给大模型」的父子索引策略。",
        standard: "文档切分本质是在「检索精准度」和「上下文完整度」之间找平衡：chunk 切太小，一句话前言不搭后语，大模型拿到了也答不全；切太大，一段里塞了三四个主题，Embedding 向量被平均化之后反而谁都搜不准。\n\n实际落地一般分三步走：基础层不用死板的固定字数硬切，而是按标题层级、自然段、句号做递归切分，再留 10%～15% 的 Overlap 重叠区防止关键结论刚好卡在切口上；遇到表格或代码块必须整块保留并补上表头说明，绝不能拦腰截断；如果业务对准确率要求更高，最实用的进阶方案是「父子文档检索」或者「句子窗口」——检索时用细粒度小块去精确匹配向量，命中后把关联的整段父级上下文取出来喂给 LLM，两边痛点就都解决了。",
      }, answerLength, brief),
    };
  }

  // 8. RAG 混合检索与 Rerank 重排
  if (
    /(?:混合检索|多路召回|BM25|Rerank|重排)/i.test(text)
    && /(?:为什么|怎么|原理|作用|区别|RAG|向量)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["rag-hybrid-rerank"],
      text: pickVariant({
        quick: "单靠向量检索抓语义同义词很强，但碰到型号、报错码、专有名词缩写经常飘；加上稀疏检索 BM25 就能把精确字面匹配补齐。双路召回用 RRF 倒数排名融合拉出候选后，再拿 Top-20 过一层 Cross-Encoder Rerank 做词对词交叉注意力精排，既保住了召回率又把最准的片段顶到前排。",
        standard: "做企业级 RAG 只靠单一路径很容易翻车：稠密向量检索擅长理解同义表达，但把整段压成一个向量后，面对错误码、合同编号、专有术语时特别容易漏；反过来传统 BM25 字面卡得死，换个说法又搜不到。\n\n所以工业界标配是「双路混合召回 + Rerank 两阶段架构」：粗排阶段并行跑向量检索和 BM25 各捞前几十条，因为两边分数尺度不同，通常用 RRF（倒数排名融合）合并去重；精排阶段只截断前 20～30 条送进 BGE-Reranker 这类 Cross-Encoder 模型，把问题和文档拼在一起跑深层交叉注意力重打分，最后挑 Top-5 喂给大模型。这样既吃到了交互模型的高精度，又把重排耗时稳稳控制在百毫秒级。",
      }, answerLength, brief),
    };
  }

  // 9. RAG vs 微调（SFT）选型与幻觉治理
  if (
    /RAG/i.test(text)
    && /微调|SFT|Fine-?tun/i.test(text)
    && /(?:区别|对比|怎么选|选型|优劣|幻觉)/.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["rag-vs-finetuning"],
      text: pickVariant({
        quick: "打个比方，RAG 像给模型发参考书「开卷考试」，适合知识频繁变动、要求句句有出处防幻觉的场景；微调像「考前集训」，适合固定输出格式、行业黑话风格或特定推理习惯，但不擅长记动态新事实。实际工程里往往先上 RAG 跑通闭环，格式或领域理解还不够再叠加轻量微调。",
        standard: "这两者解决的其实不是同一个维度的问题：RAG 解决的是「模型不知道最新或私有事实」，相当于开卷考试——知识随时能增删改、成本低，还能附带原文引用压住幻觉，缺点是受检索质量和上下文长度限制。\n\n微调（SFT）解决的是「模型不会按你的规矩说话或办事」，比如稳定输出特定 DSL/JSON、学会垂直领域的审单逻辑或语气，但拿微调去灌高频变动的业务知识不仅贵，还容易出现灾难性遗忘和张冠李戴的幻觉。所以项目选型上通常优先用 RAG 把知识底座搭起来，等遇到垂类术语理解不准或指令遵循不稳定时，再微调 Embedding/Rerank 或用 LoRA 微调生成模型，两者配合效果最好。",
      }, answerLength, brief),
    };
  }

  // 10. Transformer Self-Attention 为什么除以 sqrt(d_k)
  if (
    /(?:Attention|注意力|Transformer)/i.test(text)
    && /(?:根号|sqrt|d_k|dk|缩放)/i.test(text)
    && /(?:为什么|为何|作用|原因)/.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["vaswani2017-scaled-dot-product"],
      text: pickVariant({
        quick: "因为向量维度 d_k 变大时，Q 和 K 做点积累加出来的数值方差会跟着放大成 d_k，差距一拉大，送进 Softmax 就会变成接近非 0 即 1 的尖锐分布，落进梯度饱和区导致梯度消失。除以根号 d_k 就是把方差重新拉回 1 附近，让 Softmax 分布更柔和、反向传播梯度能正常回传。",
        standard: "核心就是为了防止点积数值太大，把后面的 Softmax 直接顶进梯度饱和区。可以简单算笔账：假设 Q 和 K 每个维度的均值是 0、方差是 1，那两个 d_k 维向量做内积，相当于把 d_k 个乘积加起来，均值还是 0，但方差直接放大到了 d_k（比如 64 或 128）。\n\n方差一大，算出来的分数有的特别大、有的特别小，一过指数型的 Softmax，最大的那个概率直接逼近 1，其余全逼近 0，导数几乎全是 0，反向传播就训不动了。除以根号 d_k 刚好把点积的标准差缩回 1，让训练初期注意力权重分布均匀、梯度顺畅。",
      }, answerLength, brief),
    };
  }

  // 11. Decoder-only / LayerNorm / RoPE
  if (
    /(?:Decoder-only|RoPE|旋转位置编码|LayerNorm.{0,8}BatchNorm|BatchNorm.{0,8}LayerNorm)/i.test(text)
    && /(?:为什么|原理|优势|区别)/i.test(text)
  ) {
    if (/LayerNorm|BatchNorm/i.test(text)) {
      return {
        source: "verified_fundamentals_card",
        evidenceIds: ["transformer-layernorm-vs-bn"],
        text: pickVariant({
          quick: "BatchNorm 是跨样本对同一个特征列求均值方差，但文本句子长短不一、Padding 一多或者小 Batch 推理时统计量就乱了；LayerNorm 是在单条样本自己的单个 Token 内部跨隐藏维做归一化，完全不依赖 Batch 大小和句子长度，天然契合变长文本生成。",
          standard: "主要因为 NLP 和大模型面对的是变长序列。BatchNorm 是在一个 Batch 内把不同句子的同一个位置放一起算均值方差——可一句话有 10 个词、另一句有 500 个词，后面全是 Padding，统计出来的均值方差根本失真，而且线上推理 Batch 很小的时候波动极大。\n\nLayerNorm（以及现在大模型常用的省掉减均值开销的 RMSNorm）直接在每个 Token 自己的特征向量内部算归一化，跟别的句子多长、Batch 是 1 还是 64 完全解耦，训练和自回归推理行为完全一致，稳定性好得多。",
        }, answerLength, brief),
      };
    }
    if (/RoPE|旋转位置编码/i.test(text)) {
      return {
        source: "verified_fundamentals_card",
        evidenceIds: ["llm-rope-encoding"],
        text: pickVariant({
          quick: "RoPE 的妙处是用「绝对位置旋转」算出了「相对位置依赖」：给位置 m 的 Q 和位置 n 的 K 分别乘上对应角度的复数旋转矩阵后，它们做内积的结果天然只取决于相对距离 m - n，而且随距离变远自然衰减，兼容线性注意力与长上下文外推。",
          standard: "早期绝对位置编码直接把位置向量加在词向量上，模型很难泛化到没见过的超长长度；而传统相对位置编码又得改注意力矩阵结构，算起来慢。RoPE（旋转位置编码）找了个非常巧的折中：它把 Q 和 K 的每两个维度看成二维平面上的向量，按各自绝对位置 m 和 n 去旋转对应角度。\n\n等 Q 和 K 一做点积，三角函数一合并，结果就只跟两者的夹角差（也就是相对距离 m - n）有关了。这样既不用改标准 Attention 和 KV Cache 的工程实现（历史 K 旋转完照样能直接缓存复用），又天然具备远程衰减特性和更好的长文本外推潜力。",
        }, answerLength, brief),
      };
    }
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["llm-decoder-only"],
      text: pickVariant({
        quick: "现代大模型选 Decoder-only，一是下一个词预测（Next-Token Prediction）天然能把所有理解和生成任务统一起来吃满海量无标注语料；二是注意力矩阵是满秩下三角，参数全用在同一套生成回路上，Scaling Law 收益最高，而且推理时天然契合 KV Cache 加速。",
        standard: "之所以从早期的 Encoder-Decoder 一边倒转向 Decoder-only，核心有三点：第一是训练效率与任务统一，所有任务都可以直接拼成一段文本做 Next-Token Prediction，一个 Batch 里每个 Token 都能产生预测损失，吃海量预训练数据时扩展性（Scaling Law）最好；第二是参数利用率，不用把参数拆成编码器和解码器两半再加一层 Cross-Attention；第三是工程推理友好，纯因果下三角掩码让历史 Token 表示固定不变，配合 KV Cache 和 PagedAttention 做流式生成非常干净高效。",
      }, answerLength, brief),
    };
  }

  // 12. KV Cache & MQA / GQA
  if (
    /(?:KV\s*Cache|GQA|MQA)/i.test(text)
    && /(?:是什么|原理|为什么|作用|怎么理解|区别|显存)/i.test(text)
    && !/(?:PagedAttention|vLLM源码|量化代码)/i.test(text)
  ) {
    const mentionsGqa = /GQA|MQA|多查询|分组查询/i.test(text);
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["llm-kv-cache-fundamentals"],
      text: pickVariant({
        quick: `KV Cache 说白了就是大模型解码阶段「拿显存换算力」：因为有因果掩码，前面词算出来的 Key 和 Value 永远不会变，存进显存后每吐一个新词只算当前这一个词的 Q、K、V 就行，省掉了把整段上文反复重算的开销。${mentionsGqa ? "而 GQA 让一组 Query 头共享同一份 K、V 头，在不怎么掉效果的前提下把 KV 显存直接砍低好几倍。" : ""}`,
        standard: `大模型生成回答分 Prefill（预填充）和 Decode（逐词解码）两步。在 Decode 阶段一个词一个词往外蹦时，因为下三角因果掩码挡着，历史 Token 看不到新词，所以它们在每一层算出来的 K 和 V 向量其实是固定死的。\n\n如果不存下来，生成第 1000 个词就得把前 999 个词全重新算一遍，完全是无用功。KV Cache 把历史 K、V 直接留在显存里，每步只算最新那个 Token 的 Q、K、V 再拼上去，把单步计算复杂度降了一维；代价就是长上下文加高并发时显存暴涨。${mentionsGqa ? "所以现在主流模型普遍用 GQA（分组查询注意力），比如 32 个 Q 头每 4 个或 8 个共用一组 KV 头，既不像 MQA 压得那么狠导致掉点，又能把 KV 显存和访存带宽需求砍掉大半。" : ""}`,
      }, answerLength, brief),
    };
  }

  // 13. vLLM & PagedAttention
  if (
    /(?:vLLM|PagedAttention)/i.test(text)
    && /(?:为什么|原理|怎么|快|显存|吞吐)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["vllm-paged-attention"],
      followUps: [
        "KV Cache 显存是怎么算的，GQA 分组查询注意力怎么省显存？",
        "FlashAttention 为什么不减少计算量却能大幅加速并把显存降到 O(N)？",
      ],
      text: pickVariant({
        quick: "传统推理给每个请求按最大长度提前划一整块连续显存存 KV Cache，但谁也不知道模型最后吐多少词，导致严重的预留浪费和外部碎片。vLLM 的 PagedAttention 借鉴操作系统虚拟内存分页，把 KV Cache 拆成固定大小的物理块按需分配、通过块表映射，把显存浪费压到极低，省出来的显存就能塞进大几倍的并发 Batch，吞吐自然翻倍。",
        standard: "大模型推理在 Decode 阶段其实是典型的访存受限（Memory-bound），吞吐上不去往往是因为 KV Cache 把显存占满了、并发 Batch 开不大。早期框架要求一个请求的 KV Cache 必须在物理显存里连续存放，只能按 `max_tokens` 提前圈地，结果大部分空间空着别人也用不了，显存利用率常常不到一半。\n\nvLLM 的 PagedAttention 直接把操作系统「虚拟内存分页」搬了过来：逻辑上连续的 Token，物理上切成固定大小的小 Block（比如每块存 16 个 Token），吐满了再动态申请下一块，中间靠一张块表（Block Table）做映射。这样几乎消除了显存碎片，遇到同一段系统 Prompt 还能像写时复制（Copy-on-Write）一样多请求共享物理块，再配合 Continuous Batching（跑完一个请求立刻插新请求进来），整体吞吐直接提了好几倍。",
      }, answerLength, brief),
    };
  }

  // 13B. FlashAttention 原理与 IO 感知优化
  if (
    /Flash\s*Attention/i.test(text)
    && /(?:为什么|原理|怎么|快|显存|区别|优势)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["dao2022-flash-attention"],
      text: pickVariant({
        quick: "标准 Attention 慢且爆显存，瓶颈其实不在算力而在 HBM 高带宽显存的反复读写——中间那张 N×N 的注意力矩阵得写回显存再读出来过 Softmax。FlashAttention 用 Tiling 分块把 Q、K、V 一小块一小块拉进片上极快的 SRAM，配合 Online Softmax 边扫边动态修正最大值和归一化分母，全程不把 N×N 大矩阵落回 HBM，既把注意力显存从 O(N²) 压到 O(N)，速度还快了好几倍。",
        standard: "很多人第一反应以为 FlashAttention 是靠近似计算省了 FLOPs，其实它算出来的结果和标准 Attention 完全精确一致，真正砍掉的是 GPU 显存读写（HBM I/O）开销。\n\n传统写法算 QK^T 得到 N×N 矩阵，写回慢速的 HBM，再读出来算 Softmax，再写回 HBM，再读出来乘 V——序列一长，光在 HBM 和计算单元之间搬数据就把时间耗光了，还得占 O(N²) 显存。FlashAttention 做了两件核心事：一是 Tiling 分块，把小块 Q、K、V 装进 GPU 片上超高速的 SRAM 里一气呵成算完；二是用 Online Softmax（局部最大值递推重缩放）解决了 Softmax 原本必须看完全局才能算分母的难题。这样整张 N×N 注意力矩阵压根不用生成落盘，显存直接降到线性 O(N)，长上下文训练和推理速度大幅提升。",
      }, answerLength, brief),
    };
  }

  // 13C. MoE（混合专家模型）原理与负载均衡
  if (
    /(?:\bMoE\b|混合专家)/i.test(text)
    && /(?:为什么|原理|怎么|优势|负载均衡|坍缩|是什么)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["llm-moe-architecture"],
      text: pickVariant({
        quick: "MoE 的核心思路是把「模型总知识容量」和「单次推理计算量」解耦：把原本一整块稠密 FFN 拆成几十上百个小专家（Expert），前面加个轻量门控 Router，每个 Token 过来只挑分数最高的 Top-K（比如 2 个）专家激活计算。这样总参数量可以堆到几百 B 保证知识面，但单 Token 实际算力只相当于一个小稠密模型；训练时再配辅助负载均衡损失（或无辅助损失动态偏置），防止流量全挤向少数几个热门专家导致路由坍缩。",
        standard: "稠密大模型有个死结：想涨能力就得加参数，但参数一加，每个 Token 推理时所有权重都得过一遍，算力和延迟线性暴涨。MoE（混合专家）就是为了打破这个绑定——它把 Transformer 里最占参数的 FFN 层拆成很多独立的子网络（专家），由一个线性门控网络（Router）给当前 Token 打分，每次只路由给 Top-K 个专家处理再加权合起来（现在像 DeepSeekMoE 还会单设几个每次必过的共享专家兜底通用知识）。\n\n工程上 MoE 最怕两件事：一是「路由坍缩」，Router 偷懒老选那两三个专家，其他专家根本训不到，一般靠辅助负载均衡 Loss 或者动态调整路由偏置（Bias）把流量摊匀；二是多机推理时的 All-to-All 跨卡通信和显存占用，虽然算得快，但所有专家权重都得常驻显存，所以特别吃大Batch高并发部署。",
      }, answerLength, brief),
    };
  }

  // 13D. MySQL B+树索引、回表、覆盖索引与最左前缀
  if (
    /(?:回表|覆盖索引|最左前缀|聚簇索引)/i.test(text)
    && /(?:是什么|原理|区别|为什么|怎么|优化|索引)/i.test(text)
    && !/(?:PostgreSQL|MongoDB)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["mysql-innodb-btree-covering-index"],
      text: pickVariant({
        quick: "InnoDB 里主键索引（聚簇索引）的 B+ 树叶子节点直接存整行数据；而普通二级索引的叶子节点只存「索引列 + 主键 ID」。所以走二级索引查整行时，得先拿到主键 ID 再回主键 B+ 树查一次，这就叫「回表」。如果查询要的列刚好全在二级索引树上（比如联合索引包含了所查字段），直接返回不用回主键树，就是「覆盖索引」，也是按「最左前缀原则」设计联合索引最常用的提速手段。",
        standard: "把 InnoDB 两棵 B+ 树长什么样想明白，这几个概念就全通了：\n\n聚簇索引（主键索引）的叶子节点直接挂着完整的整行记录，表数据本身就是按主键顺序存在这棵树上的；而二级索引（辅助索引）为了省空间和减少行移动维护成本，叶子节点只存「当前索引列的值 + 对应的主键值」。\n\n因此当你 `SELECT * WHERE name = 'x'` 走二级索引时，第一步只能在 `name` 树上摸到主键 ID，第二步还得拿着这个 ID 回主键树再做一次 B+ 树查找把整行捞出来，这第二次查找就是「回表」。如果改成只查索引里已经有的列（比如建了 `(name, age)` 联合索引，只 `SELECT age WHERE name = 'x'`），引擎在二级索引叶子上已经拿齐数据直接返回，省掉回表随机 I/O，这就叫「覆盖索引」。另外联合索引在树上是按定义顺序先排第一列、相等再排第二列，所以查询条件必须从最左边第一列开始连续匹配才能走上树索引，中间一旦跳过某列或者用了范围查询，后面的列就没法直接按树有序二分了，这就是「最左前缀原则」。",
      }, answerLength, brief),
    };
  }

  // 13E. HTTPS / TLS 握手原理
  if (
    /(?:HTTPS|TLS)/i.test(text)
    && /(?:握手|加密|原理|流程|安全|对称)/i.test(text)
    && !/(?:TCP三次握手有什么用|代码实现)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["https-tls-handshake-fundamentals"],
      text: pickVariant({
        quick: "HTTPS 的核心巧思是「非对称加密安全交换钥匙 + 对称加密高效传数据」外加「CA 数字证书防中间人冒充」。握手时客户端先收服务端证书并用本地受信任 CA 公钥验明正身；接着双方通过 ECDHE 椭圆曲线迪菲-赫尔曼交换参数，各自在本地算出同一把临时会话密钥（还具备前向安全性）；握手结束后真正传业务 HTTP 报文全走极快的 AES 等对称加密。",
        standard: "纯 HTTP 明文裸奔容易被窃听、篡改和冒充。HTTPS 在 TCP 之上加了一层 TLS，本质是用三把武器各司其职：\n\n因为 RSA/ECC 这类非对称加密算起来太慢，没法拿来加密大段网页数据，而 AES 这类对称加密极快但密钥在网上传又怕被截获，所以 TLS 把两者结合起来：第一，防冒充靠 CA 证书——服务端发来数字证书，客户端用操作系统内置的 CA 公钥校验签名，确认对面不是钓鱼中间人；第二，安全协商密钥——现代主流 TLS 1.2/1.3 普遍走 ECDHE 算法，双方交换各自随机生成的椭圆曲线公钥参数，结合握手随机数在本地独立算出完全一致的对称「会话密钥」，就算以后服务端私钥泄露也解不开历史抓包（前向安全）；第三，高效传数据——握手收尾校验完摘要后，后续所有 HTTP 通信全部用这把对称密钥做 AEAD 加密传输，既安全又几乎不拖慢吞吐。",
      }, answerLength, brief),
    };
  }

  // 14. LoRA 微调与 PPO / DPO / GRPO 对齐
  if (
    /(?:LoRA|QLoRA|DPO|GRPO|PPO)/i.test(text)
    && /(?:为什么|原理|显存|区别|对比|是什么|全量)/i.test(text)
  ) {
    if (/DPO|GRPO|PPO|对齐|RLHF/i.test(text)) {
      return {
        source: "verified_fundamentals_card",
        evidenceIds: ["llm-alignment-ppo-dpo-grpo"],
        text: pickVariant({
          quick: "PPO 是经典强化学习路线，显存里得同时扛策略、参考、奖励、价值四个模型，链路重且难调；DPO 绕开强化学习，直接拿成对的「好回答 vs 差回答」做离线偏好损失，省心省显存但受限于静态数据；GRPO（比如 DeepSeek 推理训练常用的）则砍掉了跟主模型一样大的 Critic 价值网络，改成对同一个问题采样一组回答、组内算相对平均分当优势值，特别适合代码和数学可验证奖励训练。",
          standard: "这三个刚好串起了大模型后训练对齐的演进路线：\n\n最早的 PPO 效果上限高，但工程负担极重——训练时显存里得同时塞下 Actor（在训模型）、Reference（防训歪参考模型）、Reward（打分模型）和 Critic（价值估计模型），四个大模型加采样同步，显存和调参门槛都很高。\n\nDPO 发现奖励函数能直接用策略模型和参考模型的概率比反推出来，于是干脆省掉独立奖励模型和在线采样，直接拿偏好数据对做分类式的交叉熵优化，单卡/少卡就能稳稳训，缺点是纯离线训练容易过拟合静态偏好集。\n\n到了做推理模型（如数学、代码）时又回到在线强化学习，GRPO 的神来之笔是直接把最占显存的 Critic 价值网络砍掉了：同一个问题让模型一次生成一组（比如 8 个）候选答案，拿规则或奖励模型打完分后，直接在这一组内部减均值除标准差算出相对优势，显存省了近一半而且训练非常稳。",
        }, answerLength, brief),
      };
    }
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["llm-lora-finetuning"],
      text: pickVariant({
        quick: "全量微调慢且费显存，大头其实不光是模型权重，而是每个可训参数都要存梯度和两份 Adam 优化器动量状态。LoRA 把原模型权重全部冻结，只在旁边挂两个极窄的低秩矩阵 A 和 B（比如秩 r=8 或 16），训练参数量直接缩小几百上千倍，优化器状态显存瞬间降下来，训完还能合并回原权重做到推理零额外延迟。",
        standard: "很多人以为微调显存不够是因为模型本身大，其实用 AdamW 全量微调时，真正的显存杀手是梯度和优化器的一阶、二阶动量，加起来是权重本身的好几倍。\n\nLoRA 抓住了一个核心规律：大模型适应下游任务时的权重增量矩阵其实是高度「低秩」的。所以它把原来的大矩阵 W 完全冻住不求梯度，在旁路并联一个先降维再升维的小瓶颈 B×A（中间秩 r 通常只取 8～32）。因为原模型不更新，庞大的优化器状态直接省没了，可训参数往往不到 1%；如果再叠加上把冻结底座量化成 4-bit 的 QLoRA，单张消费级显卡就能微调十亿到百亿级模型，训完把 B×A 加回原权重，上线推理连一点多余耗时都不增加。",
      }, answerLength, brief),
    };
  }

  // 15. Agent ReAct / Function Calling / MCP / Memory
  if (
    /(?:ReAct|Function\s*Calling|MCP|Model\s*Context\s*Protocol)/i.test(text)
    && /(?:是什么|原理|怎么|区别|工作|运作)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["llm-agent-react-fc-mcp"],
      text: pickVariant({
        quick: "ReAct 是让模型按「先想一步（Thought）→ 调工具（Action）→ 看返回结果（Observation）→ 再决定下一步」闭环推进，避免盲目瞎猜；Function Calling 的本质并不是模型自己去连数据库，而是把工具的 JSON Schema 塞给模型，模型输出结构化的函数名和参数，由我们的宿主代码真正执行完再把结果喂回去；MCP 则是给这套工具和上下文接入定了一套统一协议，避免每个应用重复写一堆胶水适配器。",
        standard: "可以把这三块看成 Agent 的「思考范式、调用机制、连接标准」：\n\nReAct 解决的是复杂任务一步到位容易幻觉的问题，它让大模型每走一步先做推理思考，需要外部信息就发出动作调工具，拿到真实返回结果（Observation）后再修正下一步计划，直到问题闭环。\n\nFunction Calling 则是把「调工具」标准化了——很多新手误以为是大模型自己在云端发请求，其实模型只干一件事：读懂你传过去的工具定义（名称、用途、参数 JSON Schema），判断当前该不该调，如果要调就吐出一段严格符合 Schema 的函数名与参数 JSON；真正跑 API 或查库的是我们自己的后端服务，跑完把结果作为 tool 消息塞回上下文让模型组织最终回答。\n\n而 MCP（Model Context Protocol）就像给 AI 工具生态统一了 Type-C 接口：以前接 GitHub、数据库、本地文件在每个 Agent 框架里都得重写一遍适配，按 MCP 起好 Server 后，任何支持 MCP 的客户端都能直接发现并调用这些工具和数据源。",
      }, answerLength, brief),
    };
  }

  // 16A. 算法秒答卡：两数之和（保持已有测试契约 + 卡码笔记清晰讲法）
  if (
    /两数之和/.test(text)
    && !/(?:有序|全部|所有|多组|不.{0,5}哈希|不用.{0,5}(?:字典|额外)|空间.{0,8}O\(1\)|三数|Java|C\+\+|JavaScript|TypeScript|Rust|Golang|Go语言|返回.{0,4}数值)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["audited-two-sum-python"],
      text: "这道题按标准口径做：给无序数组和目标值，返回一组和为 target 的原数组下标，同一个下标不能用两次，允许数组里有重复值，无解返回空列表。\n\n解题思路很直观：如果两层循环硬凑是 O(n^2)，其实扫到当前元素 `value` 时，我们只需要知道它的补数 `target - value` 在前面出现过没有。所以维护一个哈希字典 `seen` 存「数值 → 之前出现的下标」，边往右扫边先查补数在不在字典里——在就直接返回，不在再把当前数记进去，这样一趟遍历就能搞定，也天然不会自己跟自己配对。时间复杂度 O(n)，额外空间复杂度 O(n)；边界上留意空数组、单元素、重复元素（如 `[3, 3]` 凑 `6`）和无解情况。\n\n```python\ndef two_sum(nums, target):\n    seen = {}\n    for i, value in enumerate(nums):\n        other = target - value\n        if other in seen:\n            return [seen[other], i]\n        if value not in seen:\n            seen[value] = i\n    return []\n\n# 最小验证用例（预期结果）\nassert two_sum([2, 7, 11, 15], 9) == [0, 1]\nassert two_sum([3, 3], 6) == [0, 1]\nassert two_sum([1, 2, 2, 4], 5) == [0, 3]\nassert two_sum([], 0) == []\nassert two_sum([5], 5) == []\nassert two_sum([1, 2], 4) == []\n```\n\n简单走查一下 `[3, 3], target = 6`：第 0 轮 `seen` 为空，记下 `3 -> 0`；第 1 轮算得补数 `3` 已经在 `seen` 里，直接返回 `[0, 1]`。如果面试官追问数组已排好序且要求 O(1) 额外空间，再改用首尾双指针向中间夹逼即可。",
    };
  }

  // 16B. 算法秒答卡：反转单链表（卡码笔记 / 代码随想录双指针法）
  if (
    /反转.{0,4}链表|翻转.{0,4}链表/.test(text)
    && /(?:写|实现|代码|手撕|复杂度|怎么)/.test(text)
    && !/(?:区间|k\s*个一组|K个一组|递归专写|Java|C\+\+|Go语言)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["kama-reverse-linked-list"],
      text: "反转单链表根本不用重新new新节点，顺着把每根 `next` 指针掉个头就行，最稳的就是双指针迭代法。\n\n关键变量只需要两个指针：`prev` 初始化成 `None` 代表反转后新链表的头，`curr` 指向当前遍历节点。每走一步一定记得先用临时变量 `nxt = curr.next` 把后面的路存下来，不然一改指针后面链表就断了；接着让 `curr.next = prev` 完成掉头，再把 `prev` 和 `curr` 同步往后挪一格。时间复杂度 O(n) 只扫一趟，空间复杂度 O(1)；边界重点看空链表 `None` 和只有一个节点的情况，下面这套写法都能自然兼容。\n\n```python\nclass ListNode:\n    def __init__(self, val=0, next=None):\n        self.val = val\n        self.next = next\n\ndef reverse_list(head):\n    prev = None\n    curr = head\n    while curr is not None:\n        nxt = curr.next   # 先暂存后继节点，防止断链\n        curr.next = prev  # 指针掉头指向前驱\n        prev = curr       # prev 前移\n        curr = nxt        # curr 前移\n    return prev\n\n# 最小验证用例（预期结果）\nn1 = ListNode(1, ListNode(2, ListNode(3)))\nrev = reverse_list(n1)\nassert [rev.val, rev.next.val, rev.next.next.val, rev.next.next.next] == [3, 2, 1, None]\nassert reverse_list(None) is None\n```",
    };
  }

  // 16C. 算法秒答卡：手撕 LRU 缓存（哈希表 + 双向链表）
  if (
    /LRU/i.test(text)
    && /(?:写|实现|手撕|代码|设计)/.test(text)
    && !/(?:LFU|Java|C\+\+|Go语言|线程安全锁)/i.test(text)
  ) {
    return {
      source: "verified_fundamentals_card",
      evidenceIds: ["kama-lru-cache-python"],
      text: "手撕 LRU 要求 `get` 和 `put` 都是严格 O(1)：单用哈希表能 O(1) 查但没法记先后顺序，单用链表能维护顺序但查找是 O(n)，所以标准解法就是「哈希表 + 带哨兵头尾节点的双向链表」组合。\n\n关键变量：字典 `cache` 存 `key -> 双向链表节点`；链表靠近 `head` 放最近刚访问过的热数据，靠近 `tail` 是最久没动过的冷数据。每次 `get` 命中或者 `put` 更新已有 key，就把对应节点摘下来插回表头；容量超了直接把 `tail.prev` 摘掉并同步删字典。用虚拟头尾哨兵节点能把所有判空边界全省掉，单次操作时间复杂度 O(1)，空间复杂度 O(capacity)；边界注意 `capacity == 1` 以及更新已有 key 时不能误淘汰其他节点。\n\n```python\nclass DNode:\n    def __init__(self, key=0, val=0):\n        self.key = key\n        self.val = val\n        self.prev = None\n        self.next = None\n\nclass LRUCache:\n    def __init__(self, capacity: int):\n        self.cap = capacity\n        self.cache = {}\n        self.head = DNode()\n        self.tail = DNode()\n        self.head.next = self.tail\n        self.tail.prev = self.head\n\n    def _remove(self, node: DNode) -> None:\n        node.prev.next = node.next\n        node.next.prev = node.prev\n\n    def _add_to_head(self, node: DNode) -> None:\n        node.prev = self.head\n        node.next = self.head.next\n        self.head.next.prev = node\n        self.head.next = node\n\n    def get(self, key: int) -> int:\n        node = self.cache.get(key)\n        if not node:\n            return -1\n        self._remove(node)\n        self._add_to_head(node)\n        return node.val\n\n    def put(self, key: int, value: int) -> None:\n        if key in self.cache:\n            node = self.cache[key]\n            node.val = value\n            self._remove(node)\n            self._add_to_head(node)\n            return\n        node = DNode(key, value)\n        self.cache[key] = node\n        self._add_to_head(node)\n        if len(self.cache) > self.cap:\n            lru = self.tail.prev\n            self._remove(lru)\n            del self.cache[lru.key]\n\n# 最小验证用例（预期结果）\nlru = LRUCache(2)\nlru.put(1, 10)\nlru.put(2, 20)\nassert lru.get(1) == 10\nlru.put(3, 30)          # 淘汰最久未用的 key=2\nassert lru.get(2) == -1\nassert lru.get(3) == 30\n```",
    };
  }

  return null;
}
