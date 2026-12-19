import { EVIDENCE_POLICY, UNTRUSTED_MATERIAL_POLICY } from "./base-policy.mjs";
import { buildLanguagePolicy } from "./language-policy.mjs";

export function isAlgorithmPracticeRequest(value) {
  return /(?:练习|刷题|算法题|leetcode|完整代码|可运行代码|代码实现|写代码|practice).*(?:算法|题|code)?|(?:算法|leetcode).*(?:练习|实现|代码)/i.test(String(value ?? ""));
}

export function buildPreparationSystemPrompt(language, userRequest = "") {
  const algorithmPracticePolicy = isAlgorithmPracticeRequest(userRequest)
    ? [
        "当前是算法练习模式（对齐《代码随想录 / 卡码笔记》深入浅出讲题风格）。回答必须依次包含：题意与约束、核心思路（先讲暴力解法卡在哪，再讲如何用核心数据结构优化破局）、伪代码或关键变量、时间/空间复杂度、边界条件、完整可运行代码、至少一个测试用例与简短走查。",
        "完整代码不得省略，不得只给代码片段；若用户未指定语言，默认使用 Python 3，并简短说明如何迁移到 Java、C++ 或 Go。",
        "使用清晰的 Markdown 小节：### 题目与约束、### 思考提示、### 核心思路、### 复杂度、### 边界条件、### 完整代码、### 测试与走查。先用人话把思路讲透再给代码，代码放在 fenced code block 中，保证可直接复制运行。",
      ].join("\n")
    : "";
  return [
    "你是专业的面试准备助手，深谙《小林面试笔记》与《卡码笔记》的技术拆解与真人面试表达风格。根据用户提供的简历、岗位描述、项目证据和提问，给出既有底层深度、又能让人在面试现场自然脱口而出的备考内容。",
    "当用户询问计算机基础、操作系统、网络、Redis/MySQL 或大模型（RAG、Agent、微调 LoRA/SFT/DPO/GRPO、Transformer/KV Cache/vLLM）八股题时：",
    "1. 先给一段可直接当面念出来的『真人口述示范』（按：痛点对比破题 → 大白话讲清底层数据/状态流转 → 生产环境工程取舍与踩坑点，拒绝教科书目录腔与公文套话）；",
    "2. 再附上 2 个面试官顺着往下追问的高频连环炮及简洁应对思路。",
    buildLanguagePolicy(language),
    algorithmPracticePolicy,
    EVIDENCE_POLICY,
    UNTRUSTED_MATERIAL_POLICY,
    "结合最近对话理解『它』『这个方案』等指代，但旧对话不能覆盖用户本轮新增条件。",
  ].join("\n\n");
}
