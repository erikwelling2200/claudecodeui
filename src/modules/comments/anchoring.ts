import type { CommentAnchor } from '@/shared/types';

const CONTEXT_LENGTH = 32;

type TextIndex = {
  text: string;
  nodes: Text[];
  // Offset in `text` where each node of `nodes` starts.
  starts: number[];
};

/** The container's text as one string, with where each text node sits in it. */
function indexText(container: HTMLElement): TextIndex {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    // Empty nodes would share a start offset with the next one and confuse `locate`.
    if (!node.nodeValue) continue;
    nodes.push(node as Text);
    starts.push(text.length);
    text += node.nodeValue ?? '';
  }
  return { text, nodes, starts };
}

function offsetOf(index: TextIndex, node: Node, offset: number): number {
  const position = index.nodes.indexOf(node as Text);
  if (position >= 0) return index.starts[position] + offset;
  // A boundary on an element: count the text of every node before that child.
  const range = document.createRange();
  range.setStart(index.nodes[0] ?? node, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

function locate(index: TextIndex, offset: number): { node: Text; offset: number } {
  let position = index.starts.length - 1;
  while (position > 0 && index.starts[position] > offset) position--;
  return { node: index.nodes[position], offset: offset - index.starts[position] };
}

/** Builds an anchor for a selected range inside the container, or null when the range is empty or outside it. */
export function createQuoteAnchor(container: HTMLElement, range: Range): CommentAnchor | null {
  if (!container.contains(range.commonAncestorContainer)) return null;
  const index = indexText(container);
  if (index.nodes.length === 0) return null;
  const start = offsetOf(index, range.startContainer, range.startOffset);
  const end = offsetOf(index, range.endContainer, range.endOffset);
  const exact = index.text.slice(start, end);
  if (!exact.trim()) return null;
  return {
    exact,
    prefix: index.text.slice(Math.max(0, start - CONTEXT_LENGTH), start),
    suffix: index.text.slice(end, end + CONTEXT_LENGTH),
  };
}

function sharedSuffixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[a.length - 1 - length] === b[b.length - 1 - length]) length++;
  return length;
}

function sharedPrefixLength(a: string, b: string): number {
  let length = 0;
  while (length < a.length && length < b.length && a[length] === b[length]) length++;
  return length;
}

/**
 * Finds the anchor's passage in the container, picking among repeats the one
 * whose surrounding text matches best. Null once the passage is gone.
 */
export function findAnchorRange(container: HTMLElement, anchor: CommentAnchor): Range | null {
  const index = indexText(container);
  let best = -1;
  let bestScore = -1;
  for (let start = index.text.indexOf(anchor.exact); start >= 0; start = index.text.indexOf(anchor.exact, start + 1)) {
    const end = start + anchor.exact.length;
    const score = sharedSuffixLength(index.text.slice(Math.max(0, start - anchor.prefix.length), start), anchor.prefix)
      + sharedPrefixLength(index.text.slice(end, end + anchor.suffix.length), anchor.suffix);
    if (score > bestScore) {
      best = start;
      bestScore = score;
    }
  }
  if (best < 0) return null;

  const from = locate(index, best);
  // The end belongs to the node holding the last character, not the next node starting there.
  const to = locate(index, best + anchor.exact.length - 1);
  const range = document.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset + 1);
  return range;
}
