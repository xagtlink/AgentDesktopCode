interface Endpoint {
  node: Node;
  offset: number;
  row?: HTMLElement;
  bodySelector?: string;
  prefix?: string;
  textOffset?: number;
}

function endpoint(row: HTMLElement, node: Node, offset: number): Endpoint {
  if (!row.contains(node)) return {node,offset};
  const parent = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  const content = parent?.closest('.content-renderer') ?? parent?.closest('pre');
  const base = content && row.contains(content) ? content : row;
  const prefix = document.createRange();
  prefix.selectNodeContents(base);
  prefix.setEnd(node,offset);
  return {node,offset,row,bodySelector:base === row ? undefined : base.matches('pre') ? 'pre' : '.content-renderer',
    textOffset:prefix.toString().length,prefix:node.nodeType === Node.TEXT_NODE ? (node as Text).data.slice(0,offset) : undefined};
}

function locate(point: Endpoint): [Node,number] | undefined {
  if (!point.row) return point.node.isConnected ? [point.node,point.offset] : undefined;
  if (!point.row.isConnected) return;
  if (point.prefix !== undefined && point.node.isConnected && (point.node as Text).data.startsWith(point.prefix))
    return [point.node,point.offset];
  const base = point.bodySelector ? point.row.querySelector(point.bodySelector) ?? point.row : point.row;
  const walker = document.createTreeWalker(base,NodeFilter.SHOW_TEXT);
  let remaining = point.textOffset ?? 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = (node as Text).length;
    if (remaining <= length) return [node,remaining];
    remaining -= length;
  }
  return [base,base.childNodes.length];
}

// A cumulative snapshot can replace a React text node or turn plain text into
// a Markdown block. Restore native offsets only when the commit moved them.
export function captureStreamSelection(area: HTMLElement): (() => void) | undefined {
  const selection = document.getSelection();
  if (!selection?.anchorNode || !selection.focusNode || selection.isCollapsed) return;
  const row = area.querySelector<HTMLElement>('[data-vrow-id="live"]');
  if (!row || !(row.contains(selection.anchorNode) || row.contains(selection.focusNode))) return;
  const anchor = endpoint(row,selection.anchorNode,selection.anchorOffset);
  const focus = endpoint(row,selection.focusNode,selection.focusOffset);
  return () => {
    if (selection.anchorNode === anchor.node && selection.anchorOffset === anchor.offset
      && selection.focusNode === focus.node && selection.focusOffset === focus.offset) return;
    const a = locate(anchor);
    const f = locate(focus);
    if (a && f) selection.setBaseAndExtent(...a,...f);
  };
}
