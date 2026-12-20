import { useState } from "react";
import { Check, Copy } from "lucide-react";

interface Props {
  content: string;
  fontSize?: number;
}

interface Segment {
  kind: "text" | "code";
  lang?: string;
  value: string;
}

function parseSegments(raw: string): Segment[] {
  const segments: Segment[] = [];
  const fence = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(raw)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: "text", value: raw.slice(lastIndex, match.index) });
    }
    segments.push({ kind: "code", lang: match[1] || "code", value: match[2].replace(/\n$/, "") });
    lastIndex = fence.lastIndex;
  }
  if (lastIndex < raw.length) {
    segments.push({ kind: "text", value: raw.slice(lastIndex) });
  }
  return segments;
}

export function RichAnswerText({ content, fontSize = 14 }: Props) {
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const segments = parseSegments(content);

  const copyCode = async (code: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedIdx(idx);
      setTimeout(() => setCopiedIdx(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div style={{ fontSize, lineHeight: 1.66 }}>
      {segments.map((seg, idx) =>
        seg.kind === "code" ? (
          <div key={idx} className="code-block-wrap">
            <div className="code-block-header">
              <span>{seg.lang}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                style={{ color: "#d4d4dc", height: 22, padding: "0 8px" }}
                onClick={() => void copyCode(seg.value, idx)}
              >
                {copiedIdx === idx ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedIdx === idx ? "已复制" : "复制"}</span>
              </button>
            </div>
            <pre className="code-block-pre">
              <code>{seg.value}</code>
            </pre>
          </div>
        ) : (
          <div key={idx} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {seg.value}
          </div>
        ),
      )}
    </div>
  );
}
