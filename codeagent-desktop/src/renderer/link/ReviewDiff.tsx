import { useMemo, useState } from 'react';
import { parseUnifiedPatch } from '../app/diff/diffParse';

interface Props {
  patch: string;
  path?: string;
  oldPath?: string;
  quote?(text: string): void;
  hunkTokens?: string[];
  onStageHunk?(token: string): void;
  busy?: boolean;
}

export function ReviewDiff({patch,path,oldPath,quote,hunkTokens,onStageHunk,busy}:Props) {
  const [limit,setLimit] = useState(160);
  const lines = useMemo(() => {
    const parsed = parseUnifiedPatch(patch);
    // The single-file panel already identifies the path. Keep metadata when it
    // carries the entire change (e.g. rename/mode), and in multi-file previews.
    if (!path || !parsed.some(line => line.kind==='hunk')) return parsed;
    return parsed.filter(line => line.kind!=='file' && (line.kind!=='meta' || line.text.startsWith('\\')));
  },[patch,path]);
  let hunk = -1;
  return <div className="review-diff">
    {lines.slice(0,limit).map((line,i) => {
      if (line.kind === 'hunk') hunk++;
      const number = line.newNo ?? line.oldNo;
      if (number === null) {
        const token = line.kind === 'hunk' ? hunkTokens?.[hunk] : undefined;
        return <div className="review-diff-meta" key={i}>
          <code>{line.text}</code>
          {token && onStageHunk && <button disabled={busy} onClick={() => onStageHunk(token)}>暂存此块</button>}
        </div>;
      }
      const body = <><span>{number}</span><code>{line.sign || ' '}{line.text}</code></>;
      const className = 'diff-line ' + line.kind;
      if (!quote || !path) return <div className={className} key={i}>{body}</div>;
      const removed = line.kind === 'del';
      const quotePath = removed ? oldPath || path : path;
      return <button key={i} className={className} title="引用此行到消息" onClick={() =>
        quote(quotePath + ':' + number + (removed ? '（原文件）' : '（新文件）') + '\n> ' + line.sign + line.text)
      }>{body}</button>;
    })}
    {lines.length > limit && <button className="review-more" onClick={() => setLimit(limit + 160)}>继续显示差异 · 剩余 {lines.length - limit} 行</button>}
  </div>;
}
