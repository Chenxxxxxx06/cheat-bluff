// Original Cheat Bluff empty conversation · undestand.
export function createWorkspaceWelcome({ React, useMaterials }) {
  const h = React.createElement;
  const starters = [
    {
      title: "岗位重点与项目切入",
      desc: "结合本次 JD 和我的经历，挑出最匹配的 2 个项目与破冰话术",
      prompt: "请结合本次岗位要求和我的项目资料，挑出最契合的 2 个主讲项目，并列出最值得提前准备的 3 个核心问题，用自然口语给出要点。",
    },
    {
      title: "项目三层压力追问",
      desc: "模拟严厉技术面试官，围绕核心架构与权衡连续深挖",
      prompt: "请扮演资深技术面试官，针对我简历中最核心的一个项目向我发起第一轮深挖提问（一次只问一题，重点考察架构取舍、实验边界和我本人的具体职责）。",
    },
    {
      title: "计算机与 AI 基础抽查",
      desc: "针对岗位技术栈，练透高频原理题与自然口述节奏",
      prompt: "请结合本次岗位的技术方向，出 3 道最高频的计算机基础或大模型/RAG 原理题，并给出‘一句话结论 → 底层机制 → 工程取舍’的口述示范。",
    },
    {
      title: "算法练习模式",
      desc: "按题意约束 → 思路变量 → 复杂度 → 完整可运行代码演练",
      prompt: "进入算法练习模式：请给我出一道中等难度的经典高频手撕算法题（如链表、二叉树或滑动窗口），先让我思考，或直接示范完整解题框架与可运行 Python 3 代码。",
    },
  ];

  return function Welcome({ workspaceId, onDraft, onOpenMaterials }) {
    const { data, isLoading } = useMaterials(workspaceId);
    const materials = data?.hydrated;
    const job = materials?.jobDescription;
    const resume = materials?.resume;

    const fill = (text) => {
      onDraft(text);
      requestAnimationFrame(() => document.querySelector("[data-aether-prompt-input] textarea")?.focus());
    };

    return h(
      "section",
      { className: "cb-workspace-welcome", "aria-label": "面试准备向导" },
      h("div", { className: "cb-welcome-head" },
        h("img", { src: new URL("./cheat-bluff-icon.png", import.meta.url).href, alt: "", width: 42, height: 42 }),
        h("div", null,
          h("h2", null, job ? "准备就绪，开始针对性演练" : "这次面试，我们先攻克哪一块？"),
          h(
            "p",
            { className: "cb-welcome-summary" },
            isLoading
              ? "正在加载本次准备档案资料…"
              : job
                ? `${job.title || "岗位要求已就绪"}${resume ? " · 默认简历已关联" : " · 可随时补充简历"}`
                : resume
                  ? "默认简历已带入，补充目标岗位 JD 即可生成针对性演练。"
                  : "上传或粘贴岗位 JD，结合本地知识库演练项目深挖、基础原理与算法题。",
          ),
        ),
      ),
      h(
        "div",
        { className: "cb-welcome-bar" },
        h("button", { type: "button", onClick: () => fill("我准备面试：\n公司：\n岗位：\n岗位要求（JD）：\n") }, "粘贴岗位 JD"),
        h("button", { type: "button", onClick: onOpenMaterials }, job || resume ? "已关联资料 · 查看" : "关联简历与知识库"),
      ),
      h(
        "div",
        { className: "cb-starter-grid", "aria-label": "一键开始演练" },
        starters.map((item) => h(
          "button",
          {
            key: item.title,
            type: "button",
            className: "cb-starter-card",
            onClick: () => fill(item.prompt),
          },
          h("strong", null, item.title),
          h("span", null, item.desc),
        )),
      ),
    );
  };
}
