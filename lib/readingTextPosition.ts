import { maxReadingLineOffsetPx, maxReadingTextOffset } from "@/contracts/lesson-bookmark";

function characterRect(range: Range, node: Text, offset: number) {
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  return range.getBoundingClientRect();
}

/** Locate the first character still visible at the upper edge of the reader. */
export function sampleReadingLine(block: HTMLElement, top: number, bottom: number) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let precedingLength = 0;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    range.selectNodeContents(node);
    if (node.length && range.getBoundingClientRect().bottom > top) {
      // A prefix grows monotonically down the page, even across wrapped spaces.
      let first = 0;
      let last = node.length - 1;
      while (first < last) {
        const middle = Math.floor((first + last) / 2);
        range.setEnd(node, middle + 1);
        if (range.getBoundingClientRect().bottom > top) last = middle;
        else first = middle + 1;
      }
      const rect = characterRect(range, node, first);
      const textOffset = precedingLength + first;
      if (rect.height > 0 && rect.top < bottom && textOffset <= maxReadingTextOffset) {
        const offset = Math.round(top - rect.top);
        return { textOffset, lineOffsetPx: Math.max(-maxReadingLineOffsetPx, Math.min(maxReadingLineOffsetPx, offset)) };
      }
    }
    precedingLength += node.length;
  }
}

export function readingLineRect(block: HTMLElement, textOffset: number | undefined) {
  if (textOffset === undefined || !Number.isSafeInteger(textOffset) || textOffset < 0) return;
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  let offset = textOffset;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    if (offset >= node.length) {
      offset -= node.length;
      continue;
    }
    const rect = characterRect(document.createRange(), node, offset);
    return rect.height > 0 ? rect : undefined;
  }
}
