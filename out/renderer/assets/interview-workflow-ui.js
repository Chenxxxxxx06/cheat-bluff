export function createInterviewWorkflowViews({ React, Button, Modal = "div" }) {
  const h = React.createElement;
  const invoke = (action, input = {}) => window.api.interviewWorkflow.invoke(action, input);
  const btn = (label, click, disabled = false, variant = "outline") => h(Button, { size: "sm", variant, onClick: click, disabled }, label);
  const field = (label, value, change, area = false, max = 120, placeholder = "") => h(
    "label",
    { className: "pl-field" },
    h("span", null, label),
    h(area ? "textarea" : "input", { value, placeholder, onChange: (e) => change(e.target.value), maxLength: max, rows: area ? 6 : undefined }),
  );

  const actions = [
    ["ask", "回答最新问题"],
    ["shot", "截图分析"],
    ["toggle_auto_answer", "自动 / 手动切换"],
    ["hide", "收起 / 展开面板"],
    ["toggle_interaction", "鼠标交互解锁"],
    ["end_session", "结束本场练习"],
    ["toggle_shortcut_panel", "快捷键浮层"],
  ];

  function Settings() {
    const [name, setName] = React.useState("");
    const [message, setMessage] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [bindings, setBindings] = React.useState([]);

    React.useEffect(() => {
      let alive = true;
      Promise.all([invoke("account"), window.api.shortcuts.getBindings()]).then(([a, b]) => {
        if (alive) {
          setName(a.name);
          setBindings(b);
        }
      }).catch((e) => alive && setMessage(e.message));
      return () => {
        alive = false;
      };
    }, []);

    async function run(work) {
      setBusy(true);
      setMessage("");
      try {
        await work();
      } catch (e) {
        setMessage(e.message || "操作失败，请重试。");
      } finally {
        setBusy(false);
      }
    }

    async function preset() {
      const snapshot = await window.api.shortcuts.getBindings();
      const changes = [["ask", "Control+Alt+Space"], ["end_session", "Control+Alt+Shift+E"]];
      const applied = [];
      try {
        for (const [action, key] of changes) {
          await window.api.shortcuts.setBinding(action, key);
          applied.push(action);
        }
      } catch (e) {
        for (const action of applied.reverse()) {
          const old = snapshot.find((b) => b.action === action);
          await window.api.shortcuts.setBinding(action, old.isDefault ? null : old.accelerator);
        }
        throw e;
      }
      setBindings(await window.api.shortcuts.checkConflicts());
      setMessage("已应用简洁快捷键方案。");
    }

    return h(
      "section",
      { className: "cb-settings-card", "data-testid": "workflow-settings" },
      h("div", { className: "cb-settings-head" },
        h("div", null,
          h("h3", null, "个人称呼与快捷操作"),
          h("p", null, "设置界面显示名称，并管理练习过程中的全局快捷键。"),
        ),
      ),
      h("div", { className: "cb-inline-name" },
        field("显示名称", name, setName, false, 60, "输入你的称呼"),
        btn("保存称呼", () => run(async () => {
          const saved = await invoke("save-account", { name });
          window.dispatchEvent(new CustomEvent("cheater-account-changed", { detail: saved }));
          setMessage("称呼已保存。");
        }), busy || !name.trim(), "default"),
      ),
      h("div", { className: "cb-shortcut-header" },
        h("span", null, "当前快捷键映射"),
        h("div", { className: "pl-actions" },
          btn("应用简洁预设", () => run(preset), busy),
          btn("检测按键冲突", () => run(async () => {
            const b = await window.api.shortcuts.checkConflicts();
            setBindings(b);
            setMessage(b.some((x) => x.registered === false) ? "部分快捷键被其他软件占用，建议在「快捷键」页调整。" : "所有快捷键均可用，无占用冲突。");
          }), busy),
        ),
      ),
      h(
        "div",
        { className: "cb-shortcut-grid" },
        actions.map(([action, label]) => {
          const b = bindings.find((x) => x.action === action);
          const keyText = b?.accelerator?.replaceAll("Control", "Ctrl").replaceAll("+", " + ") ?? "未绑定";
          const conflict = b?.registered === false;
          return h(
            "div",
            { key: action, className: `cb-shortcut-item${conflict ? " is-conflict" : ""}` },
            h("span", null, label),
            h("kbd", null, keyText, conflict ? " · 占用" : ""),
          );
        }),
      ),
      message && h("p", { role: "status", className: "as-status" }, message),
    );
  }

  function Record({ interviewId }) {
    const [open, setOpen] = React.useState(false);
    const [record, setRecord] = React.useState(null);
    const [title, setTitle] = React.useState("");
    const [notes, setNotes] = React.useState("");
    const [company, setCompany] = React.useState("");
    const [role, setRole] = React.useState("");
    const [keywords, setKeywords] = React.useState("");
    const [message, setMessage] = React.useState("");
    const [busy, setBusy] = React.useState(false);

    async function run(fn) {
      setBusy(true);
      setMessage("");
      try {
        await fn();
      } catch (e) {
        setMessage(e.message || "操作失败");
      } finally {
        setBusy(false);
      }
    }

    async function show() {
      await run(async () => {
        const r = await invoke("record", { interviewId });
        setRecord(r);
        setTitle(r.title);
        setNotes(r.reviewNotes ?? "");
        setCompany(r.company ?? "");
        setRole(r.jobRole ?? "");
        setKeywords((r.keywords ?? []).join("，"));
        setOpen(true);
      });
    }

    async function save() {
      const r = await invoke("save-record", {
        interviewId,
        title,
        reviewNotes: notes,
        company,
        jobRole: role,
        keywords: keywords.split(/[,，、]/).map((x) => x.trim()).filter(Boolean),
      });
      setRecord(r);
      return r;
    }

    async function generateDigest() {
      await run(async () => {
        const digest = await window.api.studyCoach.invoke("review-digest", { interviewId });
        setNotes((prev) => (prev.trim() ? `${prev.trim()}\n\n${digest.markdown}` : digest.markdown));
        setMessage(`已自动提取 ${digest.questionCount} 个提问生成结构化复盘摘要，记得点击保存。`);
      });
    }

    const statuses = { completed: "已完成", failed: "失败", cancelled: "已取消", generating: "未完成 / 中断" };

    return h(
      React.Fragment,
      null,
      btn("命名与复盘", show, busy),
      !open && message && h("span", { role: "status" }, message),
      open && h(
        Modal,
        { onDismiss: () => { if (!busy) setOpen(false); }, className: "pl-modal", role: "dialog", "aria-modal": true, "aria-label": "面试命名与复盘" },
        h(
          "section",
          { className: "pl-modal-body" },
          h("div", { className: "pl-row" },
            h("h2", null, "面试命名与复盘工作台"),
            btn("一键提炼问题摘要", generateDigest, busy),
          ),
          field("记录名称", title, setTitle),
          h("div", { className: "cb-field-grid" }, field("公司", company, setCompany, false, 100), field("岗位", role, setRole, false, 100)),
          field("关键词（逗号分隔）", keywords, setKeywords, false, 400, "例如：RAG，Redis，Agent"),
          field("复盘笔记", notes, setNotes, true, 30000, "记录表现亮点、卡壳问题与后续补充计划…"),
          h(
            "div",
            { className: "pl-actions" },
            btn("保存名称与笔记", () => run(async () => { await save(); setMessage("名称与笔记已保存。"); }), busy, "default"),
            btn("转入知识库复盘", () => run(async () => {
              await save();
              await invoke("review-to-library", { interviewId });
              setMessage("问题与笔记已同步至当前个人档案复盘题集。");
            }), busy),
            btn("导出 JSON 归档", () => run(async () => {
              await save();
              const r = await invoke("export-json", { interviewId });
              setMessage(r.canceled ? "已取消导出" : "完整文字记录已导出。");
            }), busy),
            btn("完成并关闭", () => { setOpen(false); location.reload(); }, busy),
          ),
          message && h("p", { role: "status", className: "pl-notice" }, message),
          h("details", null, h("summary", null, `双方对话转写（${record?.transcripts?.length ?? 0} 条）`), (record?.transcripts ?? []).map((t, i) => h("div", { key: i, className: "pl-source" }, h("div", null, h("strong", null, t.source === "mic" ? "我的发言" : "对方提问 / 系统声音"), h("p", { className: "pl-content" }, t.content))))),
          h("details", null, h("summary", null, `AI 辅助参考记录（${record?.answerAttempts?.length ?? 0} 次）`), (record?.answerAttempts ?? []).map((t) => h("div", { key: t.id, className: "pl-source" }, h("div", null, h("strong", null, `${statuses[t.status] ?? t.status} · ${t.question}`), h("p", { className: "pl-content" }, t.partialText || t.error || "尚无回答"), t.evidence?.length > 0 && h("p", { className: "pl-muted" }, `证据引用：${t.evidence.map((e) => e.title).join("；")}`))))),
        ),
      ),
    );
  }

  function changed(detail) {
    window.dispatchEvent(new CustomEvent("cheater-records-changed", { detail }));
  }

  function RecordActions({ interviewId, title, status, detail = false }) {
    const [mode, setMode] = React.useState(null);
    const [name, setName] = React.useState(title || "");
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");
    const menu = React.useRef(null);

    function open(next) {
      if (menu.current) menu.current.open = false;
      setName(title || "");
      setError("");
      setMode(next);
    }

    async function submit() {
      setBusy(true);
      setError("");
      try {
        const result = await invoke(mode === "delete" ? "delete-record" : "save-record", { interviewId, ...(mode === "rename" ? { title: name } : {}) });
        changed({ action: mode === "delete" ? "deleted" : "renamed", id: interviewId, title: result.title });
        setMode(null);
        if (detail && mode === "delete") location.hash = "/interviews";
      } catch (e) {
        setError(e.message?.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") || "操作失败，请重试。");
      } finally {
        setBusy(false);
      }
    }

    return h(
      React.Fragment,
      null,
      h("details", { ref: menu, className: "cw-record-menu" }, h("summary", { "aria-label": `管理记录：${title || "未命名面试"}`, title: "重命名或删除记录" }, "⋯"),
        h("div", { className: "cw-menu-items" }, h("button", { type: "button", onClick: () => open("rename") }, "重命名"), h("button", { type: "button", onClick: () => open("delete"), disabled: status === "in_progress", title: status === "in_progress" ? "请先结束面试" : undefined }, "删除记录"))),
      mode && h(
        Modal,
        { onDismiss: () => { if (!busy) setMode(null); }, className: "pl-modal", role: "dialog", "aria-modal": true, "aria-label": mode === "delete" ? "删除面试记录" : "重命名面试记录", onKeyDown: (e) => { if (e.key === "Escape" && !busy) setMode(null); } },
        h(
          "section",
          { className: "pl-modal-body cw-small-dialog" },
          h("h2", null, mode === "delete" ? "移至回收站？" : "重命名面试记录"),
          mode === "delete"
            ? h(React.Fragment, null, h("p", { className: "cw-record-name" }, title || "未命名面试"), h("p", { className: "pl-muted" }, "移入已删除列表后可随时恢复，不会影响已沉淀的知识卡。"))
            : h("label", { className: "pl-field" }, h("span", null, "记录名称"), h("input", { autoFocus: true, value: name, maxLength: 120, placeholder: "例如：公司 · 算法实习 · 一面", onChange: (e) => setName(e.target.value), onKeyDown: (e) => { if (e.key === "Enter" && name.trim() && !busy) void submit(); } })),
          error && h("p", { role: "alert", className: "pl-alert" }, error),
          h("div", { className: "pl-actions" }, btn("取消", () => setMode(null), busy), h(Button, { size: "sm", variant: mode === "delete" ? "destructive" : "default", disabled: busy || (mode === "rename" && !name.trim()), onClick: submit }, busy ? "处理中…" : mode === "delete" ? "确认删除" : "保存名称")),
        ),
      ),
    );
  }

  function RecordTools() {
    const [last, setLast] = React.useState(null);
    const [open, setOpen] = React.useState(false);
    const [records, setRecords] = React.useState([]);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState("");

    React.useEffect(() => {
      const onChange = (e) => {
        if (e.detail?.action === "deleted") setLast(e.detail);
      };
      window.addEventListener("cheater-records-changed", onChange);
      return () => window.removeEventListener("cheater-records-changed", onChange);
    }, []);

    async function load() {
      setError("");
      setBusy(true);
      try {
        setRecords(await invoke("deleted-records"));
        setOpen(true);
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }

    async function restore(id) {
      setBusy(true);
      setError("");
      try {
        await invoke("restore-record", { interviewId: id });
        setLast(null);
        setRecords((r) => r.filter((x) => x.id !== id));
        changed({ action: "restored", id });
      } catch (e) {
        setError(e.message);
      } finally {
        setBusy(false);
      }
    }

    return h(
      "div",
      { className: "cw-record-tools" },
      last && h("div", { role: "status", className: "cw-undo" }, h("span", null, `已移入回收站：“${last.title}”`), btn("撤销", () => restore(last.id), busy)),
      btn("回收站", load, busy),
      error && h("p", { role: "alert" }, error),
      open && h(
        Modal,
        { onDismiss: () => { if (!busy) setOpen(false); }, className: "pl-modal", role: "dialog", "aria-modal": true, "aria-label": "已删除记录", onKeyDown: (e) => { if (e.key === "Escape") setOpen(false); } },
        h(
          "section",
          { className: "pl-modal-body" },
          h("div", { className: "pl-row" }, h("h2", null, "记录回收站"), btn("关闭", () => setOpen(false), busy)),
          records.length
            ? records.map((r) => h("div", { className: "pl-source", key: r.id }, h("div", null, h("strong", null, r.title), h("p", { className: "pl-muted" }, `删除于 ${new Date(r.deletedAt).toLocaleString("zh-CN")}`)), btn("恢复", () => restore(r.id), busy)))
            : h("p", { className: "pl-empty" }, "回收站为空。"),
        ),
      ),
    );
  }

  return { Settings, Record, RecordActions, RecordTools };
}
