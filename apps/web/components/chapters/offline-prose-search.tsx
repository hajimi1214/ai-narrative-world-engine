"use client";

import { useMemo, useRef, useState } from "react";

export function literalProseMatches(text: string, query: string): { start: number; end: number }[] {
  if (!query) return [];
  const matches: { start: number; end: number }[] = [];
  let start = text.indexOf(query);
  while (start !== -1) {
    matches.push({ start, end: start + query.length });
    start = text.indexOf(query, start + query.length);
  }
  return matches;
}

export function OfflineProseSearch({ text, textareaId, disabled = false }: { text: string; textareaId: string; disabled?: boolean }) {
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<{ text: string; query: string; index: number } | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const matches = useMemo(() => literalProseMatches(text, query), [text, query]);
  const currentIndex = selection?.text === text && selection.query === query ? selection.index : -1;

  function navigate(direction: 1 | -1, keepSearchFocus = false) {
    if (disabled || !matches.length) return;
    const textarea = document.getElementById(textareaId) as HTMLTextAreaElement | null;
    if (!textarea || textarea.value !== text) return;
    const index = currentIndex < 0
      ? (direction === 1 ? 0 : matches.length - 1)
      : (currentIndex + direction + matches.length) % matches.length;
    const match = matches[index];
    setSelection({ text, query, index });
    textarea.focus({ preventScroll: true });
    textarea.setSelectionRange(match.start, match.end);
    const lineNumber = text.slice(0, match.start).split("\n").length - 1;
    const lineHeight = Number.parseFloat(window.getComputedStyle(textarea).lineHeight) || 30;
    textarea.scrollTop = Math.max(0, lineNumber * lineHeight - textarea.clientHeight / 2);
    if (keepSearchFocus) searchInput.current?.focus({ preventScroll: true });
  }

  return <div className="stack" style={{ minWidth: 0 }}>
    <label className="field" htmlFor={`${textareaId}-search`}>
      <span>查找本机稿正文</span>
      <input id={`${textareaId}-search`} ref={searchInput} type="search" value={query} disabled={disabled} aria-controls={textareaId} aria-describedby={`${textareaId}-search-status`} placeholder="输入要定位的原文（区分大小写）" onChange={(event) => { setQuery(event.target.value); setSelection(null); }} onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.key !== "Enter" || event.ctrlKey || event.metaKey || event.altKey) return;
        event.preventDefault();
        if (!event.repeat) navigate(event.shiftKey ? -1 : 1, true);
      }} />
    </label>
    <div className="row" style={{ flexWrap: "wrap", minWidth: 0 }}>
      <button type="button" className="secondary" style={{ minHeight: 44 }} disabled={disabled || !matches.length} aria-controls={textareaId} onClick={() => navigate(-1)}>上一处</button>
      <button type="button" className="secondary" style={{ minHeight: 44 }} disabled={disabled || !matches.length} aria-controls={textareaId} onClick={() => navigate(1)}>下一处</button>
      <small id={`${textareaId}-search-status`} className="muted" role="status" style={{ overflowWrap: "anywhere" }}>{matches.length ? currentIndex < 0 ? `共 ${matches.length} 处，尚未定位` : `${currentIndex + 1} / ${matches.length} 处` : query ? "未找到匹配文字" : "输入文字查找本机稿"}</small>
    </div>
  </div>;
}
