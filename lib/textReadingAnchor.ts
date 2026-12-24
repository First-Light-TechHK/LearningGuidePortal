import type { LessonContent } from "@/contracts/lesson-content";

/** Blocks counted for v2 text reading anchors. Kept in sync with the DOM collector
 * after server sanitisation and browser rendering: unsupported wrappers such as
 * `figure` and attributes such as `data-exhibit-id` never reach the rendered DOM,
 * so they cannot be anchor blocks. */
export const TEXT_ANCHOR_BLOCKS = [
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "pre",
  "table", "img", "[data-exhibit-card]",
] as const;

const EXHIBIT_ATTRIBUTES = ["data-exhibit-card"] as const;
const ATOMIC_TAGS = new Set(["table", "pre", "img"]);
const LEAF_TEXT_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote"]);
const BLOCK_DESCENDANT_TAGS = new Set([
  "p", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "pre", "table",
  "div", "section", "article", "ul", "ol", "dl", "dt", "dd", "header", "footer", "aside", "nav", "main", "form", "fieldset",
]);
const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

type HtmlElementNode = {
  kind: "element";
  tag: string;
  attrs: Record<string, string>;
  children: HtmlNode[];
};
type HtmlNode = HtmlElementNode | { kind: "text"; text: string };

export type TextAnchorBlock = {
  tag: string;
  exhibit?: boolean;
  attrs?: Record<string, string>;
};

function decodeAttribute(value: string) {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&");
}

function parseAttributes(source: string) {
  const attrs: Record<string, string> = {};
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    const name = match[1].toLowerCase();
    if (!name || name === "/") continue;
    attrs[name] = decodeAttribute(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

function parseHtml(html: string): HtmlNode[] {
  const root: HtmlElementNode = { kind: "element", tag: "#root", attrs: {}, children: [] };
  const stack: HtmlElementNode[] = [root];
  const current = () => stack[stack.length - 1];
  let index = 0;
  while (index < html.length) {
    const next = html.indexOf("<", index);
    if (next < 0) {
      if (index < html.length) current().children.push({ kind: "text", text: html.slice(index) });
      break;
    }
    if (next > index) current().children.push({ kind: "text", text: html.slice(index, next) });
    if (html.startsWith("<!--", next)) {
      const end = html.indexOf("-->", next + 4);
      index = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith("<!", next) || html.startsWith("<?", next)) {
      const end = html.indexOf(">", next + 2);
      index = end < 0 ? html.length : end + 1;
      continue;
    }
    if (html[next + 1] === "/") {
      const end = html.indexOf(">", next + 2);
      const name = (end < 0 ? html.slice(next + 2) : html.slice(next + 2, end)).trim().toLowerCase().split(/\s+/)[0];
      if (end < 0) break;
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (stack[depth].tag === name) {
          stack.length = depth;
          break;
        }
      }
      index = end + 1;
      continue;
    }
    // Find the closing bracket while respecting quoted attribute values.
    let end = next + 1;
    let quote: string | null = null;
    for (; end < html.length; end++) {
      const char = html[end];
      if (quote) {
        if (char === quote) quote = null;
      } else if (char === '"' || char === "'") {
        quote = char;
      } else if (char === ">") {
        break;
      }
    }
    if (end >= html.length) {
      current().children.push({ kind: "text", text: html.slice(next) });
      break;
    }
    const raw = html.slice(next + 1, end);
    const selfClosing = /\/\s*$/.test(raw);
    const withoutSlash = selfClosing ? raw.replace(/\/\s*$/, "") : raw;
    const nameMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/.exec(withoutSlash);
    if (!nameMatch) {
      current().children.push({ kind: "text", text: html.slice(next, end + 1) });
      index = end + 1;
      continue;
    }
    const tag = nameMatch[1].toLowerCase();
    const attrs = parseAttributes(withoutSlash.slice(nameMatch[0].length));
    const element: HtmlElementNode = { kind: "element", tag, attrs, children: [] };
    current().children.push(element);
    index = end + 1;
    if (tag === "script" || tag === "style") {
      const close = new RegExp(`</${tag}\\s*>`, "i");
      const rest = html.slice(index);
      const found = close.exec(rest);
      if (found) index += found.index + found[0].length;
      else index = html.length;
      continue;
    }
    if (!selfClosing && !VOID_TAGS.has(tag)) stack.push(element);
  }
  return root.children;
}

function isExhibit(node: HtmlElementNode) {
  return EXHIBIT_ATTRIBUTES.some(attribute => Object.prototype.hasOwnProperty.call(node.attrs, attribute));
}

function containsBlockDescendant(node: HtmlElementNode): boolean {
  for (const child of node.children) {
    if (child.kind !== "element") continue;
    if (isExhibit(child) || BLOCK_DESCENDANT_TAGS.has(child.tag)) return true;
    if (containsBlockDescendant(child)) return true;
  }
  return false;
}

function isUnwrappedMarker(node: HtmlElementNode) {
  return Object.prototype.hasOwnProperty.call(node.attrs, "data-node-id")
    || Object.prototype.hasOwnProperty.call(node.attrs, "data-instance-type")
    || (node.attrs.class || "").split(/\s+/).includes("instance-node");
}

function collectHtmlNode(node: HtmlElementNode, output: TextAnchorBlock[]) {
  if (isExhibit(node)) {
    output.push({ tag: node.tag, exhibit: true, attrs: node.attrs });
    return;
  }
  if (ATOMIC_TAGS.has(node.tag)) {
    output.push({ tag: node.tag, attrs: node.attrs });
    return;
  }
  if (LEAF_TEXT_TAGS.has(node.tag)) {
    if (containsBlockDescendant(node)) collectHtmlNodes(node.children, output);
    else output.push({ tag: node.tag, attrs: node.attrs });
    return;
  }
  collectHtmlNodes(node.children, output);
}

function collectHtmlNodes(nodes: HtmlNode[], output: TextAnchorBlock[], topLevel = false) {
  for (const node of nodes) {
    if (node.kind === "text") {
      // The client wraps each top-level text node in its own paragraph block.
      if (topLevel && node.text.trim()) output.push({ tag: "p" });
      continue;
    }
    if (topLevel && isUnwrappedMarker(node)) {
      // Inline node/exhibit markers are unwrapped before the client builds blocks.
      collectHtmlNodes(node.children, output, true);
      continue;
    }
    collectHtmlNode(node, output);
  }
}

export function textAnchorBlocksFromHtml(html: string | null | undefined): TextAnchorBlock[] {
  if (!html) return [];
  const blocks: TextAnchorBlock[] = [];
  collectHtmlNodes(parseHtml(html), blocks, true);
  return blocks;
}

export function textAnchorBlockCount(html: string | null | undefined): number {
  return textAnchorBlocksFromHtml(html).length;
}

/** Reading anchor payload for a v2 text checkpoint. */
export function blockTextAnchor(contentId: string | null | undefined, index: number) {
  return { paragraphId: `${contentId || "body"}:paragraph:${index}`, anchorVersion: 2 as const };
}

function childrenOf(element: Element): Element[] {
  const children = element.children;
  return children ? Array.from(children as ArrayLike<Element>) : [];
}

function elementIsExhibit(element: Element) {
  return EXHIBIT_ATTRIBUTES.some(attribute => element.hasAttribute(attribute));
}

function elementContainsBlockDescendant(element: Element): boolean {
  for (const child of childrenOf(element)) {
    const tag = child.tagName.toLowerCase();
    if (elementIsExhibit(child) || BLOCK_DESCENDANT_TAGS.has(tag)) return true;
    if (elementContainsBlockDescendant(child)) return true;
  }
  return false;
}

function visitDomElement(element: Element, output: { element: Element; index: number }[]) {
  const tag = element.tagName.toLowerCase();
  if (elementIsExhibit(element)) return output.push({ element, index: output.length });
  if (ATOMIC_TAGS.has(tag)) return output.push({ element, index: output.length });
  if (LEAF_TEXT_TAGS.has(tag)) {
    if (elementContainsBlockDescendant(element)) for (const child of childrenOf(element)) visitDomElement(child, output);
    else output.push({ element, index: output.length });
    return;
  }
  for (const child of childrenOf(element)) visitDomElement(child, output);
}

/** Collect the visible reading blocks from the `.la-prose` containers under root.
 * Rich text renders one `.la-prose` per authored top-level block, so every
 * container contributes to the same running block index. */
export function collectTextAnchorBlocks(root: Element | Document | DocumentFragment): { element: Element; index: number }[] {
  const output: { element: Element; index: number }[] = [];
  const prose = "classList" in root && (root as Element).classList.contains("la-prose")
    ? [root as Element]
    : Array.from((root as Element | Document | DocumentFragment).querySelectorAll(".la-prose"));
  for (const container of prose) for (const child of childrenOf(container)) visitDomElement(child, output);
  return output;
}

function textBlocks(content: LessonContent | undefined) {
  return content?.type === "text" ? textAnchorBlocksFromHtml(content.html) : [];
}

/** Text LP number: H1 ordinal across active text contents; falls back to the
 * content ordinal when no H1 learning point exists. PDFs keep content ordinals. */
export function textLearningPointLp({ lessonNumber, contents, contentId, blockIndex }: {
  lessonNumber: number | string;
  contents: readonly LessonContent[];
  contentId?: string | null;
  blockIndex: number;
}): string {
  const active = contents.filter(content => content && content.active !== false && (content.type === "text" || content.type === "pdf"));
  let targetIndex = contentId ? active.findIndex(content => content.id === contentId) : -1;
  if (targetIndex < 0) targetIndex = active.findIndex(content => content.type === "text");
  if (targetIndex < 0) targetIndex = 0;
  const target = active[targetIndex];
  if (!target || target.type === "pdf") return `${lessonNumber}.${targetIndex + 1}`;
  const textContents = active.filter(content => content.type === "text");
  const blocksByContent = new Map<string, TextAnchorBlock[]>();
  let hasHeading = false;
  for (const content of textContents) {
    const blocks = textBlocks(content);
    blocksByContent.set(content.id, blocks);
    if (blocks.some(block => block.tag === "h1")) hasHeading = true;
  }
  if (!hasHeading) return `${lessonNumber}.${targetIndex + 1}`;
  let priorHeadings = 0;
  for (const content of active) {
    if (content.type !== "text") continue;
    if (content.id === target.id) break;
    priorHeadings += (blocksByContent.get(content.id) || []).filter(block => block.tag === "h1").length;
  }
  const blocks = blocksByContent.get(target.id) || [];
  const bounded = blocks.length ? Math.max(0, Math.min(blocks.length - 1, Number.isFinite(blockIndex) ? Math.trunc(blockIndex) : 0)) : -1;
  const within = bounded < 0 ? 0 : blocks.slice(0, bounded + 1).filter(block => block.tag === "h1").length;
  return `${lessonNumber}.${Math.max(1, priorHeadings + within)}`;
}
