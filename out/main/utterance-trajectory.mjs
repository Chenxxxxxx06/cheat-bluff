import { isSkillExperienceQuestion } from "./knowledge/answer-style.mjs";
import { asksPersonalContribution, isExplicitDeepDiveQuestion } from "./knowledge/conversation-context.mjs";
import { isCounterfactualDesignQuestion } from "./knowledge/grounded-project-answer.mjs";
import { splitQuestionParts } from "./knowledge/question-parts.mjs";
import { normalizeAnswerLength } from "./knowledge/realtime-answer-card.mjs";
import { PROJECT_NAMES } from "./knowledge/spoken-answer.mjs";
import { classifyInterviewQuestion } from "./prompts/realtime.mjs";

const CONVERSATIONAL_STOPWORDS_RE = /(?:请问|请|麻烦|帮我|我看(?:到)?|简历(?:里|上|中)?|刚才|前面|刚刚|接下来|想问(?:一下)?|问一下|能不能|能否|可不可以|跟我们|给我们|向我们|和我们|你们|咱们|我们|那个|这个|一下|项目|里面|当中|怎么(?:样)?|如何|怎样|咋(?:样)?|什么(?:样)?|啥(?:样)?|为什么|为何|图啥|介绍(?:一下|下)?|讲讲|讲一下|讲一讲|说说|说一下|说一说|聊聊|聊一下|聊一聊|唠唠|唠一唠|掰扯(?:一下)?|盘一盘|顺一顺|细说|谈谈|谈一下|谈一谈|分享(?:一下|下)?|简单|详细|展开|到底|本质上|大概|有没有|可以|具体|是否|结合|自己|实际|经验|理解|看法|想法|思考|考虑|体会|感受|角度|层面|这块|这部分|当时|平时|一般|通常|通俗|你的|你|我|它|吗|么|呢|啊|吧|嘛|呀|呃|嗯|的|了|是|在)/gu;

const EXPLICIT_INTERROGATIVE_OR_PROMPT_RE = /(?:怎么|如何|怎样|咋(?:搞|做|办|整|想|选|样|解决|设计|处理|实现|优化|防|解)?|为什么|为何|凭什么|图啥|(?<!没)什么|啥|哪(?:个|些|块|里|儿|种|几|方|点|部分|一步|一层)|多少|谁(?:来|写|做|负责)|是否|有没有|能不能|能否|可不可以|会不会|是不是|对不对|行不行|好不好|需不需要|要不要|讲讲|讲一下|讲一讲|说说|说一下|说一说|聊聊|聊一下|聊一聊|唠唠|唠一唠|掰扯(?:一下)?|盘一盘|顺一顺|细说|谈谈|谈一下|谈一谈|自我介绍|介绍(?:一下|下)|(?:^|[，,。；;\s]|(?:那|再|先|请|麻烦|帮我|跟我们|给我们|简单|详细|具体|重点)+)介绍(?!(?:说|到|过|了))|分享(?:一下|下)|(?:解释|分析|对比|阐述|简述|概述|拆解|复盘)(?!(?:了|过|着))|比较(?:一下|下)|展开(?:讲|说|聊聊|唠唠|介绍)|手撕|写(?:个|一|段|道)?代码|编码实现|编程实现|现场(?:写|编程|实现)|(?:请|麻烦|帮我|现场|试着)[^，,。？?]{0,18}(?:实现|设计|写)(?!(?:了|过|着))|(?:设计|实现|写)(?:一个|一套|一段|一道)|用\s*(?:python|java|c\+\+|golang|go|rust|javascript|typescript|js|ts|sql)\s*(?:写|实现|设计)(?!(?:了|过))|(?:假如|假设|如果|要是)(?:现在|让你|给你|要你|由你|换你|把.{1,26}(?:改成|换成|迁移到|搬到|扩展到)|重做|推倒重来)|吗|么|[？?])/iu;

const ACTIONABLE_QUESTION_CUE_RE = new RegExp(
  `${EXPLICIT_INTERROGATIVE_OR_PROMPT_RE.source}|(?:区别|异同|优劣|优缺点|(?:核心|底层|工作|运行)?原理|复杂度|瓶颈|难点|亮点|挑战|取舍|权衡|有啥坑|踩过啥坑|什么坑|有啥讲究|有啥说法|差在哪|卡在哪|强在哪)`,
  "iu",
);

const DECLARATIVE_ECHO_PREFIX_RE = /^(?:(?:嗯+|好(?:的|吧)?|行|对|那|另外|还有|ok|okay)[，,、\s]*)*(?:(?:我)?看(?:到)?(?:你(?:的)?|咱们)?(?:简历|材料|资料|项目|论文|仓库|代码)|你(?:的)?(?:简历|材料|论文)(?:里|上|中)?(?:写|说|提到|写着|写到|介绍|有)|(?:我)?看你在[^，,。？?]{1,28}(?:里(?:面)?|中|上|期间)(?:负责|做|参与|实现|设计|写|用|搭建|主导)|(?:你|我)?(?:刚才|前面|刚刚)(?:也)?(?:听你)?(?:提到|说|讲到|讲|聊到|介绍)|听你(?:刚才)?(?:说|讲|提到|介绍))/iu;

const TECH_POLARITY_PATTERNS = Object.freeze([
  ["pol_sync", /(?<!异)同步/u],
  ["pol_async", /异步/u],
  ["pol_proc", /进程/u],
  ["pol_thread", /线程/u],
  ["pol_coro", /协程/u],
  ["pol_pess", /悲观锁?/u],
  ["pol_opt", /乐观锁?/u],
  ["pol_fair_lock", /(?<!非)公平锁/u],
  ["pol_unfair_lock", /非公平锁/u],
  ["pol_deepcopy", /深拷贝/u],
  ["pol_shallowcopy", /浅拷贝/u],
  ["pol_penetration", /(?:缓存)?穿透/u],
  ["pol_breakdown", /(?:缓存)?击穿/u],
  ["pol_avalanche", /(?:缓存)?雪崩/u],
  ["pol_dirty_read", /脏读/u],
  ["pol_nonrep_read", /不可重复读/u],
  ["pol_phantom_read", /幻读/u],
  ["pol_shake3", /三次握手/u],
  ["pol_wave4", /四次挥手/u],
  ["pol_bplus", /b\+树/iu],
  ["pol_btree", /(?<!\+)b-?树/iu],
  ["pol_rbtree", /红黑树/u],
  ["pol_strong_cons", /强一致/u],
  ["pol_eventual_cons", /最终一致/u],
  ["pol_clustered_idx", /(?<!非)聚簇索引/u],
  ["pol_nonclustered_idx", /非聚簇索引/u],
  ["pol_epoll_lt", /水平触发/u],
  ["pol_epoll_et", /边缘触发/u],
]);

const CONSTRAINT_PATTERNS = Object.freeze([
  ["neg_no_use", /(?:不用|不能用|不要用|禁止|不借助|不依赖)/iu],
  ["neg_general", /(?:不是|不要|不能|不考虑|除了|没做过|没有)/iu],
  ["pivot_contrast", /(?:但(?:是)?|不过|反而|相反|另外|同时|以及|分别)/iu],
  ["compare", /(?:区别|对比|异同|相比|跟.+比|和.+比|优劣|优缺点|还是)/iu],
  ["what_if", /(?:假如|假设|如果.{0,14}(?:改|换|迁|重做)|重做一遍)/iu],
  ["lang_java", /\bjava\b/iu],
  ["lang_cpp", /c\+\+/iu],
  ["lang_go", /\b(?:golang|go语言)\b/iu],
  ["lang_rust", /\brust\b/iu],
  ["lang_js", /\b(?:javascript|typescript)\b/iu],
  ["space_o1", /o\(\s*1\s*\)/iu],
  ["recursion", /(?:递归|非递归|迭代)/iu],
  ["count_two", /两(?:个|点|句|条|项|种)/u],
  ["count_one", /一(?:句|句话|分钟)/u],
]);

const VISUAL_DEICTIC_CUE_RE = /(?:(?:你|请|麻烦|帮我|先)?看(?:一下|下|一看|看)?(?:我(?:们)?(?:这边|这里)?)?(?:的)?(?:屏幕|投屏|共享(?:屏幕|画面|窗口)?|当前画面|白板|(?:代码)?编辑器|\bide\b|聊天(?:框|区|窗口)|公屏)(?:上|里|中)?|(?:(?:发在|发到|贴在|写在)(?:了)?)?(?:屏幕|投屏|共享(?:屏幕|画面|窗口)|白板|(?:代码)?编辑器|聊天(?:框|区|窗口)|公屏)(?:上|里|中)(?:面)?(?:的)?(?:这(?:道|个|段|行|张|份|页|题)|那(?:道|个|段)|题目|代码|问题)|(?:我)?(?:投屏|共享屏幕)(?:给你的|上的|里的))/iu;
const VISUAL_OBJECT_DEICTIC_RE = /(?:(?:你|请|麻烦|帮我|先)?看(?:一下|下|一看|看)(?:这(?:段|行|块|几行|处)(?:代码|实现|函数|报错|日志|sql)|这(?:张|幅)(?:图|架构图|时序图|流程图|截图)|当前这(?:道|个)(?:算法|编程)?题))/iu;
const NON_VISUAL_CONTEXT_RE = /(?:简历|材料|资料|项目(?:经历|经验)?|论文|刚才|前面|上面(?:说|讲|提))/iu;

export function isVisualDeicticQuestion(value) {
  const normalized = String(value ?? "").trim();
  if (normalized.length < 4) return false;
  if (VISUAL_DEICTIC_CUE_RE.test(normalized)) return true;
  if (VISUAL_OBJECT_DEICTIC_RE.test(normalized) && !NON_VISUAL_CONTEXT_RE.test(normalized)) return true;
  return false;
}

export function isListeningBackchannel(value) {
  const clean = String(value ?? "").replace(/[\s，。！？、,.!?~～…—-]+/gu, "").trim();
  if (!clean || clean.length > 10) return false;
  return /^(?:嗯+|啊+|哦+|噢+|好(?:的|吧|嘞|呀|啊)?|对(?:的|啊|呀|呢)?|是(?:的|啊|呀)?|行(?:的|吧|啊)?|明白(?:了)?|了解(?:了)?|知道了|收到|可以(?:的)?|没问题|有道理|继续(?:说|讲)?|你继续(?:说|讲)?|听得见|ok|okay|yes|yeah|yep|right|uhhuh|mhm){1,3}$/iu.test(clean);
}

export function isDeclarativeEchoSetup(value) {
  const normalized = String(value ?? "").trim();
  if (normalized.length < 6) return false;
  if (/[？?]$/u.test(normalized)) return false;
  if (!DECLARATIVE_ECHO_PREFIX_RE.test(normalized)) return false;
  return !EXPLICIT_INTERROGATIVE_OR_PROMPT_RE.test(normalized);
}

export function isDanglingSetupClause(value) {
  const normalized = String(value ?? "").trim();
  if (normalized.length < 6) return false;
  if (/[？?]$/u.test(normalized)) return false;
  if (isDeclarativeEchoSetup(normalized)) return true;
  if (/(?:看待|怎么看)/u.test(normalized) || EXPLICIT_INTERROGATIVE_OR_PROMPT_RE.test(normalized)) {
    return false;
  }
  if (/[,，、：:—–-]$/u.test(normalized)) return true;
  if (ACTIONABLE_QUESTION_CUE_RE.test(normalized)) return false;
  const stripped = normalized.replace(/[。！!.]+$/u, "");
  return /(?:就是(?:说)?|怎么说呢|换句话说|那个|这个|比如说|关于|说到|至于|另外(?:就是)?|我看你(?:简历|项目|论文)?(?:里|上|中)?.*|(?:啊|呢|吧|嘛))$/u.test(stripped);
}

const DANGLING_CONNECTOR_END_RE = /(?:怎么|如何|怎样|咋|为什么|为何|哪(?:个|些|种|块)|关于|对于|针对|通过|基于|利用|使用|采用|除了|把|被|让|给|向|往|从|改成|换成|变成|迁(?:移)?到|扩展到|升级到|拆成|引入|接入|(?<![之缀总求加最大])和|与|跟|或者|以及|还是|而且|并且|如果|假如|假设|要是|因为|所以|比如|例如|的时候|的话|过程(?:中|里)|情况(?:下|里)|场景(?:下|里)|背景(?:下|里))$/iu;
const BARE_TRANSITIVE_VERB_END_RE = /(?:解决|处理|实现|设计|优化|防止|避免|保证|支持|对比|比较|解释|分析|排查|定位|应对|控制|管理|维护)$/iu;
const DANGLING_MANNER_VERB_END_RE = /(?:(?:是|都)(?:怎么|如何|怎样)|(?:在[^，,。？?]+?(?:里(?:面)?|中|内|上|下|阶段|过程|时候)|(?:^|[，,；;\s])(?:那|另外|还有|请问|我看|刚才)?(?:你|你们|咱们|我们|自己|这个|那个|系统|项目|架构|模块|线上|平时|当时|一般|通常)+)(?:是|都|平时|当时|线上|一般|通常)*(?:怎么|如何|怎样|用什么|通过什么))(?:去|来)?(?:解决|处理|实现|设计|优化|防止|避免|保证|支持|对比|比较|解释|分析|排查|定位|应对|控制|管理|维护)$/iu;
const BARE_ALGO_PROMPT_END_RE = /^(?:请|帮我|现场|手撕)?(?:用\s*[a-z+]+\s*)?(?:写(?:个|一|段)?代码|手撕|编程|编码)?(?:实现|设计|写)$/iu;

export function isClauseSemanticallyCompleteForDraft(cleanText, { coreTerms, projects = [], asksContribution = false } = {}) {
  const trimmed = String(cleanText ?? "").trim();
  if (!trimmed || trimmed.length < 6) return false;
  if (DANGLING_CONNECTOR_END_RE.test(trimmed)) return false;
  const lastClause = trimmed.split(/[，,；;。！？!?]/u).at(-1)?.trim() ?? trimmed;
  if (DANGLING_CONNECTOR_END_RE.test(lastClause)) return false;
  const termCount = coreTerms?.size ?? 0;
  if (BARE_TRANSITIVE_VERB_END_RE.test(lastClause)) {
    if (DANGLING_MANNER_VERB_END_RE.test(lastClause) || BARE_ALGO_PROMPT_END_RE.test(lastClause)) {
      return false;
    }
    const withoutVerb = lastClause.replace(BARE_TRANSITIVE_VERB_END_RE, "").replace(/(?:怎么|如何|怎样|请|写代码|手撕)/gu, "").trim();
    if (withoutVerb.length < 2) return false;
    return termCount >= 3 || asksContribution;
  }
  if (/(?:介绍|讲讲|说说|聊聊|唠唠|盘一盘|谈谈)$/u.test(lastClause)) {
    return projects.length > 0 || termCount >= 2 || /(?:自我介绍|自己)/u.test(trimmed);
  }
  return termCount >= 2 || asksContribution || /(?:自我介绍|介绍一下(?:你自己|自己))/u.test(trimmed);
}

export function computeSemanticTrajectory(text, conversationContext = null) {
  const raw = String(text ?? "").normalize("NFKC").replace(/\s+/gu, " ").trim();
  const cleanText = raw
    .replace(/[？?。！!，,、；;：:\s]+$/gu, "")
    .replace(/(?:啊|呢|吧|嘛|呃|嗯)+$/gu, "")
    .trim();
  const projects = [...new Set(conversationContext?.projects ?? [])].sort();
  const questionType = conversationContext?.questionType ?? classifyInterviewQuestion(raw);
  const generalKnowledge = Boolean(conversationContext?.generalKnowledge);
  const counterfactual = isCounterfactualDesignQuestion(raw);
  const skillExperience = isSkillExperienceQuestion(raw);
  const asksContribution = asksPersonalContribution(raw);
  const visualDeictic = isVisualDeicticQuestion(raw);
  const partCount = Math.max(1, splitQuestionParts(raw).length);
  const constraints = CONSTRAINT_PATTERNS
    .filter(([, pattern]) => pattern.test(raw))
    .map(([key]) => key);
  const polarityTags = TECH_POLARITY_PATTERNS
    .filter(([, pattern]) => pattern.test(raw))
    .map(([key]) => key);
  const techTokens = extractTechIdentifiers(cleanText, projects);
  const coreTerms = extractCoreSemanticTerms(cleanText, projects);
  const hasQuestionCue = ACTIONABLE_QUESTION_CUE_RE.test(raw);
  const clauseComplete = isClauseSemanticallyCompleteForDraft(cleanText, {
    coreTerms,
    projects,
    asksContribution,
  });
  const readyForDraft = Boolean(
    cleanText
    && !visualDeictic
    && !isListeningBackchannel(raw)
    && !isDanglingSetupClause(raw)
    && clauseComplete
    && (
      (cleanText.length >= 8 && hasQuestionCue)
      || (/[？?]$/u.test(raw) && cleanText.length >= 5)
    ),
  );

  return {
    raw,
    cleanText,
    projects,
    questionType,
    generalKnowledge,
    counterfactual,
    skillExperience,
    asksContribution,
    visualDeictic,
    partCount,
    constraints,
    polarityTags,
    techTokens,
    coreTerms,
    hasQuestionCue,
    readyForDraft,
  };
}

export function isTrajectoryCompatible(draftTrajectory, targetText, targetConversationContext = null) {
  if (!draftTrajectory?.cleanText) return false;
  const target = typeof targetText === "object" && targetText?.coreTerms
    ? targetText
    : computeSemanticTrajectory(targetText, targetConversationContext);
  if (!target.cleanText) return false;
  if (draftTrajectory.projects.join(",") !== target.projects.join(",")) return false;
  if (draftTrajectory.questionType !== target.questionType) return false;
  if (draftTrajectory.generalKnowledge !== target.generalKnowledge) return false;
  if (draftTrajectory.counterfactual !== target.counterfactual) return false;
  if (draftTrajectory.skillExperience !== target.skillExperience) return false;
  if (draftTrajectory.asksContribution !== target.asksContribution) return false;
  if (Boolean(draftTrajectory.visualDeictic) !== Boolean(target.visualDeictic)) return false;
  if (draftTrajectory.partCount !== target.partCount) return false;
  if (draftTrajectory.constraints.join("|") !== target.constraints.join("|")) return false;
  if ((draftTrajectory.polarityTags ?? []).join("|") !== (target.polarityTags ?? []).join("|")) return false;
  if ((draftTrajectory.techTokens ?? []).join("|") !== (target.techTokens ?? []).join("|")) return false;
  if (draftTrajectory.cleanText.toLowerCase() === target.cleanText.toLowerCase()) return true;

  const draftTerms = draftTrajectory.coreTerms;
  const targetTerms = target.coreTerms;
  if (!draftTerms.size || !targetTerms.size) {
    return draftTrajectory.cleanText.toLowerCase() === target.cleanText.toLowerCase();
  }
  let shared = 0;
  for (const term of draftTerms) {
    if (targetTerms.has(term)) shared += 1;
  }
  const retainedRatio = shared / draftTerms.size;
  const coverageRatio = shared / targetTerms.size;
  return retainedRatio >= 0.8 && coverageRatio >= 0.72;
}

const CONSTRAINT_LABELS = Object.freeze({
  neg_no_use: "禁用指定结构",
  space_o1: "空间 O(1)",
  recursion: "递归/迭代限定",
  lang_java: "Java",
  lang_cpp: "C++",
  lang_go: "Go",
  lang_rust: "Rust",
  lang_js: "JS/TS",
  count_one: "精简一句",
  count_two: "双要点",
});

export function buildSpeculativeIntentPlan(question, retrieval = null, precomputedTrajectory = null) {
  const trimmed = String(question ?? "").trim();
  const context = retrieval?.conversationContext ?? null;
  const trajectory = precomputedTrajectory ?? computeSemanticTrajectory(trimmed, context);
  const projects = context?.projects ?? trajectory.projects ?? [];
  const concreteProjects = projects.filter((p) => p && p !== "profile");
  const scope = concreteProjects.length
    ? concreteProjects.map((id) => PROJECT_NAMES[id] || id).join(" / ")
    : projects.includes("profile")
      ? "个人档案"
      : retrieval?.fromSharedBagu
        ? "通用技术八股"
        : "";

  const activeConstraintNotes = (trajectory.constraints ?? [])
    .map((key) => CONSTRAINT_LABELS[key])
    .filter(Boolean)
    .slice(0, 3);
  if (trajectory.partCount > 1) activeConstraintNotes.push(`${trajectory.partCount} 问分答`);
  const constraintPrefix = activeConstraintNotes.length ? `约束：${activeConstraintNotes.join(" · ")} ｜ ` : "";

  if (trajectory.visualDeictic) {
    return {
      intent: "屏幕识题",
      strategy: `${constraintPrefix}已感知屏幕指代，落音自动捕获当前画面并结合视觉模型作答`,
      scope: scope || "当前画面",
    };
  }
  if (trajectory.counterfactual) {
    return {
      intent: "架构推演",
      strategy: `${constraintPrefix}锚定现有架构工程边界 → 推演替代机制与核心权衡`,
      scope,
    };
  }
  if (trajectory.asksContribution) {
    return {
      intent: "贡献边界",
      strategy: `${constraintPrefix}聚焦本人独立负责模块，主动区分团队协作与既有底座`,
      scope,
    };
  }
  if (trajectory.skillExperience) {
    return {
      intent: "技术边界",
      strategy: "坦诚未直接落地实操，迁移相近架构经验并给出切入路径",
      scope,
    };
  }
  if (concreteProjects.length > 1 || (concreteProjects.length === 1 && trajectory.constraints?.includes("compare"))) {
    return {
      intent: "横向对比",
      strategy: `${constraintPrefix}对齐场景约束差异 → 对比核心机制取舍与验证指标`,
      scope,
    };
  }
  if (concreteProjects.length === 1) {
    return {
      intent: "项目深挖",
      strategy: `${constraintPrefix}定性结论先行 → 核心机制与边界设计 → 量化验证结果`,
      scope,
    };
  }
  if (projects.includes("profile") || context?.personalBackground) {
    return {
      intent: "个人主线",
      strategy: "串联核心研究与工程主线，保持事实口径与简历一致",
      scope: scope || "个人档案",
    };
  }
  if (trajectory.questionType === "algorithm") {
    return {
      intent: "算法编码",
      strategy: `${constraintPrefix}解题思路 → 核心伪代码 → 时间/空间复杂度 → 边界条件与完整代码`,
      scope,
    };
  }
  if (trajectory.questionType === "system_design") {
    return {
      intent: "系统设计",
      strategy: `${constraintPrefix}明确读写规模与一致性目标 → 核心模块拆分 → 扩容与降级容错`,
      scope,
    };
  }
  if (trajectory.questionType === "behavioral") {
    return {
      intent: "经历复盘",
      strategy: "交代真实处境与约束 → 个人关键判断动作 → 可验证结果",
      scope,
    };
  }
  return {
    intent: "核心原理",
    strategy: `${constraintPrefix}一句话定性结论 → 底层工作机制 → 生产边界与取舍`,
    scope,
  };
}

export function resolveEffectiveTurnAnswerLength(configuredLength = "standard", questionText = "") {
  const base = normalizeAnswerLength(configuredLength);
  if (base === "standard" && isExplicitDeepDiveQuestion(questionText)) {
    return "deep";
  }
  return base;
}

export function shouldEnableDeepDiveContinuation({
  interview = null,
  retrieval = null,
  answerLength = "standard",
  parentMessageId = null,
  resolvedText = "",
  preReadProblem = false,
  deliveredAnswers = null,
} = {}) {
  if (preReadProblem || !deliveredAnswers?.size) return false;
  if (
    parentMessageId
    || retrieval?.conversationContext?.explicitDeepDive === true
    || Boolean(retrieval?.conversationContext?.anchor)
  ) {
    return true;
  }
  const answers = Array.isArray(interview?.answers) ? interview.answers : [];
  const currentProjects = (retrieval?.conversationContext?.projects ?? []).filter(
    (p) => p && p !== "profile",
  );
  if (currentProjects.length > 0) {
    return answers.some((msg) => {
      if (!msg) return false;
      const msgProjects = Array.isArray(msg.projects) ? msg.projects : [];
      const lowerContent = typeof msg.content === "string" ? msg.content.toLowerCase() : "";
      return currentProjects.some(
        (p) => msgProjects.includes(p) || lowerContent.includes(String(p).toLowerCase()),
      );
    });
  }
  if (answerLength !== "deep") return false;
  const raw = String(resolvedText ?? "").trim();
  if (!raw) return false;
  const explicitReset = /^(?:(?:好[的吧]?|嗯+|行|对|那)[，,、\s]*)*(?:换(?:个|道|一题|个问题|个方向|个基础题|个话题|个项目)|先不(?:聊|说|讲)|下一个(?:问题|项目))/iu.test(raw);
  if (explicitReset) return false;
  const normCurrent = raw.normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
  const repeatedUserQuestion = normCurrent.length > 0 && answers.some(
    (msg) =>
      msg?.role === "user"
      && String(msg.content ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "") === normCurrent,
  );
  if (repeatedUserQuestion) return true;
  return /(?:刚才|上面|前面|这块|这部分|这里|继续|展开|再细说|^那)/u.test(raw);
}

export function extractCoreSemanticTerms(cleanText, projects = []) {
  let stripped = String(cleanText ?? "").replace(/(\d),(?=\d{3}(?:,\d{3})*(?!\d))/gu, "$1").toLowerCase();
  for (const project of projects) {
    if (project) stripped = stripped.split(String(project).toLowerCase()).join(" ");
  }
  stripped = stripped.replace(CONVERSATIONAL_STOPWORDS_RE, " ");
  const terms = new Set(stripped.match(/[a-z0-9_+.#-]{2,}/gu) ?? []);
  for (const seq of stripped.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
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

export const GENERIC_EN_WORDS = new Set([
  "project", "projects", "recent", "latest", "introduce", "experience", "your", "about",
  "system", "design", "code", "write", "please", "explain", "question", "tell", "what", "how", "why",
]);

export function extractTechIdentifiers(cleanText, projects = []) {
  let stripped = String(cleanText ?? "").toLowerCase();
  for (const project of projects) {
    if (project) stripped = stripped.split(String(project).toLowerCase()).join(" ");
  }
  const tokens = new Set();
  for (const m of stripped.matchAll(/\bo\(\s*([a-z0-9+^*]+(?:\s*log\s*[a-z0-9]+)?)\s*\)/giu)) {
    tokens.add(`o(${m[1].replace(/\s+/gu, "")})`);
  }
  for (const rawTok of stripped.match(/[a-z][a-z0-9_+.#-]{1,31}/giu) ?? []) {
    const cleanTok = rawTok.replace(/^[.#-]+|[.#-]+$/gu, "");
    if (cleanTok.length < 2 || GENERIC_EN_WORDS.has(cleanTok)) continue;
    tokens.add(cleanTok);
  }
  return [...tokens].sort();
}

export const POLARITY_DISPLAY_LABELS = Object.freeze({
  pol_sync: "同步",
  pol_async: "异步",
  pol_proc: "进程",
  pol_thread: "线程",
  pol_coro: "协程",
  pol_pess: "悲观锁",
  pol_opt: "乐观锁",
  pol_fair_lock: "公平锁",
  pol_unfair_lock: "非公平锁",
  pol_deepcopy: "深拷贝",
  pol_shallowcopy: "浅拷贝",
  pol_penetration: "缓存穿透",
  pol_breakdown: "缓存击穿",
  pol_avalanche: "缓存雪崩",
  pol_dirty_read: "脏读",
  pol_nonrep_read: "不可重复读",
  pol_phantom_read: "幻读",
  pol_shake3: "三次握手",
  pol_wave4: "四次挥手",
  pol_bplus: "B+树",
  pol_btree: "B树",
  pol_rbtree: "红黑树",
  pol_strong_cons: "强一致",
  pol_eventual_cons: "最终一致",
  pol_clustered_idx: "聚簇索引",
  pol_nonclustered_idx: "非聚簇索引",
  pol_epoll_lt: "水平触发",
  pol_epoll_et: "边缘触发",
});
