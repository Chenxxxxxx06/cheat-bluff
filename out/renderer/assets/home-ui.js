export function createHomeView({ React, Button, StartButton, Modal = "div" }) {
  const h = React.createElement;
  return function Home({ onPrepare, disabled = false }) {
    const [data, setData] = React.useState(null);
    const [error, setError] = React.useState("");
    const [creating, setCreating] = React.useState(false);
    const [name, setName] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [radarOpen, setRadarOpen] = React.useState(false);
    const [jdText, setJdText] = React.useState("");
    const [radar, setRadar] = React.useState(null);
    const [radarError, setRadarError] = React.useState("");

    React.useEffect(() => {
      let alive = true;
      window.api.personalLibrary.invoke("snapshot").then((d) => {
        if (alive) setData(d);
      }).catch(() => {});
      return () => {
        alive = false;
      };
    }, []);

    const profile = data?.profile;
    const usableCount = (data?.cards ?? []).filter((c) => ["ready", "confirmed"].includes(c.status)).length;

    async function prepare() {
      setBusy(true);
      setError("");
      try {
        await onPrepare(name.trim(), profile?.id);
        setCreating(false);
      } catch (e) {
        setError(e.message || "创建失败，请重试。");
      } finally {
        setBusy(false);
      }
    }

    async function runRadar() {
      setBusy(true);
      setRadarError("");
      try {
        const res = await window.api.studyCoach.invoke("jd-readiness", { profileId: profile?.id, jdText });
        setRadar(res);
      } catch (e) {
        setRadarError(String(e.message || "分析未完成").replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""));
      } finally {
        setBusy(false);
      }
    }

    return h(
      "section",
      { className: "cw-home", "aria-label": "开始面试与准备" },
      h(
        "svg",
        { className: "cx-home-mark", viewBox: "0 0 48 48", fill: "none", stroke: "currentColor", strokeWidth: 2, "aria-hidden": true },
        h("path", { d: "M13 12c0-6 8-8 12-4 6-2 12 2 12 8 6 3 6 12 1 15-1 8-9 12-16 8-7 3-14-2-14-9-6-5-3-15 5-18Z" }),
        h("path", { d: "m17 20 5 5-5 5m11 0h6" }),
      ),
      profile && h(
        "button",
        {
          type: "button",
          className: "cw-profile-pill",
          onClick: () => { location.hash = "/knowledge-bases"; },
          title: "查看个人资料与知识卡",
        },
        h("span", { className: "cw-status-dot", "aria-hidden": true }),
        h("span", null, profile.name),
        h("span", { className: "cw-pill-sep" }, "·"),
        h("span", { className: "cw-pill-muted" }, `${usableCount} 张已核验知识卡`),
      ),
      h("h1", null, "把经历讲清楚，把下一场面试准备好"),
      h("p", { className: "cw-home-subtitle" }, "基于你的真实项目材料与岗位要求，梳理口述要点、演练追问并沉淀复盘。"),
      h(
        "div",
        { className: "cw-home-actions", "data-slot": "direct-interview-start" },
        h(StartButton,{workspaceId:null,label:'开始面试',className:'cw-start-primary'}),
        h(
          Button,
          {
            variant: "outline",
            className: "cw-prepare-button",
            disabled: disabled || busy,
            onClick: () => { setName(""); setError(""); setCreating(true); },
          },
          "新建准备档案",
        ),
      ),
      h(
        "div",
        { className: "cw-studio-cards", "aria-label": "备考快捷工具" },
        h(
          "button",
          {
            type: "button",
            className: "cw-studio-card",
            onClick: () => { setRadarError(""); setRadarOpen(true); },
          },
          h("strong", null, "岗位 JD 契合自检"),
          h("span", null, "粘贴目标岗位要求，秒查优势项目与待补技术盲区"),
        ),
        h(
          "button",
          {
            type: "button",
            className: "cw-studio-card",
            onClick: () => {
              location.hash = "/knowledge-bases";
              setTimeout(() => window.dispatchEvent(new CustomEvent("cheater-library-tab", { detail: "cards" })), 60);
            },
          },
          h("strong", null, "三层提纲速记练习"),
          h("span", null, "定调句 + 逻辑锚点词 + 遮挡自测，告别死记硬背"),
        ),
        h(
          "button",
          {
            type: "button",
            className: "cw-studio-card",
            onClick: () => { location.hash = "/interviews"; },
          },
          h("strong", null, "面试时间线与复盘"),
          h("span", null, "回看双方对话记录，一键提炼未答稳的核心问题"),
        ),
      ),
      creating && h(
        Modal,
        {
          className: "pl-modal",
          onDismiss: () => { if (!busy) setCreating(false); },
          role: "dialog",
          "aria-modal": true,
          "aria-label": "新建面试准备",
          onKeyDown: (e) => { if (e.key === "Escape" && !busy) setCreating(false); },
        },
        h(
          "section",
          { className: "pl-modal-body cw-small-dialog" },
          h("h2", null, "新建面试准备档案"),
          h("p", { className: "pl-muted" }, "例如：字节跳动 · AI Agent 实习 · 一面。之后可随时重命名。"),
          h(
            "label",
            { className: "pl-field" },
            h("span", null, "准备档案名称"),
            h("input", {
              autoFocus: true,
              value: name,
              maxLength: 120,
              placeholder: "公司 · 岗位 · 轮次",
              onChange: (e) => setName(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter" && !busy) void prepare(); },
            }),
          ),
          error && h("p", { role: "alert", className: "pl-alert" }, error),
          h(
            "div",
            { className: "pl-actions" },
            h(Button, { variant: "outline", disabled: busy, onClick: () => setCreating(false) }, "取消"),
            h(Button, { disabled: busy, onClick: prepare }, busy ? "创建中…" : "创建并进入"),
          ),
        ),
      ),
      radarOpen && h(
        Modal,
        {
          className: "pl-modal",
          onDismiss: () => { if (!busy) setRadarOpen(false); },
          role: "dialog",
          "aria-modal": true,
          "aria-label": "岗位 JD 契合自检",
          onKeyDown: (e) => { if (e.key === "Escape" && !busy) setRadarOpen(false); },
        },
        h(
          "section",
          { className: "pl-modal-body cb-radar-modal" },
          h(
            "div",
            { className: "pl-row" },
            h("div", null, h("h2", null, "岗位 JD 契合度与备考作战单"), h("p", { className: "pl-muted" }, "基于你本机已核验的知识卡即时比对，不上传外部服务器。")),
            h(Button, { variant: "outline", size: "sm", onClick: () => setRadarOpen(false) }, "关闭"),
          ),
          h(
            "label",
            { className: "pl-field" },
            h("span", null, "目标岗位要求（JD）"),
            h("textarea", {
              rows: 4,
              value: jdText,
              maxLength: 12000,
              placeholder: "粘贴招聘页面中的岗位职责与任职要求…",
              onChange: (e) => setJdText(e.target.value),
            }),
          ),
          radarError && h("p", { role: "alert", className: "pl-alert" }, radarError),
          h(
            "div",
            { className: "pl-actions" },
            h(Button, { disabled: busy || !jdText.trim(), onClick: runRadar }, busy ? "分析中…" : "生成备考作战单"),
            radar && h(
              Button,
              {
                variant: "outline",
                disabled: busy,
                onClick: async () => {
                  setRadarOpen(false);
                  await onPrepare("岗位专项准备", profile?.id);
                },
              },
              "以此新建准备对话",
            ),
          ),
          radar && h(
            "div",
            { className: "cb-radar-result" },
            h(
              "div",
              { className: "cb-radar-kpis" },
              h("div", { className: "cb-radar-kpi" }, h("span", null, "技术词覆盖率"), h("strong", null, `${radar.coverageRatio}%`)),
              h("div", { className: "cb-radar-kpi" }, h("span", null, "已覆盖关键词"), h("strong", null, `${radar.matchedTerms.length} 项`)),
              h("div", { className: "cb-radar-kpi" }, h("span", null, "待补强盲区"), h("strong", null, `${radar.uncoveredTerms.length} 项`)),
            ),
            radar.recommendedProjects.length > 0 && h(
              "div",
              { className: "cb-radar-block" },
              h("h4", null, "主攻契合项目（建议自我介绍重点展开）"),
              h("div", { className: "cb-chip-list" }, radar.recommendedProjects.map((p) => h("span", { key: p.project, className: "cb-chip is-good" }, p.name))),
            ),
            radar.uncoveredTerms.length > 0 && h(
              "div",
              { className: "cb-radar-block" },
              h("h4", null, "知识卡尚未直接覆盖的关键词（考前建议复习基础概念）"),
              h("div", { className: "cb-chip-list" }, radar.uncoveredTerms.map((t) => h("span", { key: t, className: "cb-chip is-warn" }, t))),
            ),
            radar.drills.length > 0 && h(
              "div",
              { className: "cb-radar-block" },
              h("h4", null, "本场靶向自测题单"),
              h(
                "ul",
                { className: "cb-drill-list" },
                radar.drills.map((d, idx) => h(
                  "li",
                  { key: idx },
                  h("span", { className: "cb-drill-tag" }, d.kind),
                  h("span", null, d.question),
                )),
              ),
            ),
          ),
        ),
      ),
    );
  };
}
