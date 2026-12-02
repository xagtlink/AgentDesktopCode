import type { LinkMessage, LinkPage } from '../../../electron/shared/link';

export interface TranscriptRow extends LinkMessage { displayKey: string }
export interface Transcript {
  stable: TranscriptRow[];
  tail?: TranscriptRow;
  rows: TranscriptRow[];
  live: boolean;
  liveSeq: number;
  before?: string;
}
export type ReadDirection = 'initial' | 'earlier' | 'forward' | 'reconnect';
export const emptyTranscript: Transcript = {stable:[],rows:[],live:false,liveSeq:0};

function equalMessage(left: LinkMessage, right: LinkMessage) {
  return left.id === right.id && left.role === right.role && left.kind === right.kind
    && left.text === right.text && left.tool === right.tool && left.error === right.error
    && left.truncated === right.truncated && left.seq === right.seq && left.done === right.done;
}

function lowerBound(rows: TranscriptRow[], id: number) {
  let start = 0;
  let end = rows.length;
  while (start < end) {
    const mid = (start + end) >>> 1;
    if (Number(rows[mid]!.id) < id) start = mid + 1;
    else end = mid;
  }
  return start;
}

export function applyTranscriptPage(previous: Transcript, page: LinkPage, direction: ReadDirection): Transcript {
  const historical = direction === 'earlier';
  const before = historical || direction === 'initial' ? page.before : previous.before;
  let stable = previous.stable;
  let tail = previous.tail;
  let liveSeq = previous.liveSeq;
  const lastId = Number(stable.at(-1)?.id ?? 0);
  const incoming = historical ? undefined : page.items.find(row => row.id === 'live');
  const arrived = historical ? [] : page.items.filter(row => row.id !== 'live' && Number(row.id) > lastId);
  // A sealed tail can be revised on disk. When no live copy accompanies a
  // new durable row, match the newest compatible row in this page only.
  const previousTail = previous.tail;
  const matching = previousTail && arrived.findLast(row => row.role === previousTail.role &&
    (row.text === previousTail.text || (incoming?.done !== false && row.text === incoming?.text)
      || (!incoming && (row.kind === previousTail.kind || previousTail.kind === 'live' && !row.tool))));
  for (const row of page.items) {
    if (row.id === 'live') continue;
    const index = lowerBound(stable,Number(row.id));
    const existing = stable[index];
    const sameId = existing?.id === row.id;
    if (sameId && equalMessage(existing,row)) continue;
    if (stable === previous.stable) stable = stable.slice();
    const displayKey = sameId ? existing.displayKey : matching === row ? tail!.displayKey : row.id;
    stable.splice(index,sameId ? 1 : 0,{...row,displayKey});
  }
  if (!historical) {
    if (page.previewEnded || matching || arrived.some(row => row.role === 'user')) tail = undefined;
    if (incoming) {
      const fresh = incoming.seq === undefined || incoming.seq >= liveSeq || direction === 'reconnect';
      if (fresh) {
        const repeated = !tail && liveSeq > 0 && incoming.seq === liveSeq && !previous.tail && direction === 'forward';
        const newlyLanded = arrived.at(-1);
        const duplicate = incoming.done !== false && newlyLanded?.role === incoming.role && newlyLanded.text === incoming.text;
        liveSeq = incoming.seq ?? liveSeq;
        if (duplicate) tail = undefined;
        else if (!repeated && (!tail || !equalMessage(tail,incoming))) {
          const key = tail?.displayKey ?? 'live:' + (stable.at(-1)?.id ?? '0') + ':' + String(incoming.seq ?? 0);
          tail = {...incoming,displayKey:key};
        }
      }
    }
  }
  const live = historical ? previous.live : page.live;
  if (stable === previous.stable && tail === previous.tail && before === previous.before &&
    live === previous.live && liveSeq === previous.liveSeq) return previous;
  const rows = stable === previous.stable && tail === previous.tail ? previous.rows : tail ? [...stable,tail] : stable;
  return {stable,tail,rows,live,before,liveSeq};
}
