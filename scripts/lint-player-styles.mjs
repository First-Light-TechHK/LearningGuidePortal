import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";

const interaction = new Set([":hover", ":active", ":focus", ":focus-visible", ":focus-within", ":enabled"]);

// Restrict generic-button checks to global styles and known player containers.
// Component-specific selectors (e.g. a toolbar) style a different set of buttons.
const playerContainers = new Set(["la", "la-player", "la-content-player", "la-video-stage", "la-controlled-video", "la-video-expanded"]);

function hasInteraction(nodes) {
  return nodes.some(node => node.type === "pseudo" && node.value !== ":where" &&
    (interaction.has(node.value) || node.nodes?.some(selector => hasInteraction(selector.nodes))));
}

// The exclusion must apply to the button itself and hold in every alternative.
function excludesSurface(nodes) {
  return nodes.some(node => {
    if (node.type !== "pseudo") return false;
    if (node.value === ":not") {
      return node.nodes.some(({ nodes: parts }) => parts.length === 1 &&
        parts[0].type === "class" && parts[0].value === "la-video-surface");
    }
    return [":where", ":is"].includes(node.value) &&
      node.nodes.every(selector => excludesSurface(selector.nodes));
  });
}

// Only the last compound paints the target. Descendants like the buffering
// badge and buttons scoped to a specific toolbar may have their own backgrounds.
function checkSelector(selector, declaration) {
  const nodes = selector.nodes;
  const subject = nodes.slice(nodes.findLastIndex(node => node.type === "combinator") + 1);
  if (subject.some(node => node.type === "class" && node.value === "la-video-surface")) {
    if (!["transparent", "none"].includes(declaration.value.toLowerCase())) {
      return "The video click surface must stay transparent. Paint feedback on a child.";
    }
    return;
  }
  if (!subject.some(node => node.type === "tag" && node.value === "button")) return;
  if (nodes.some(node => node.type === "class" && !playerContainers.has(node.value))) return;
  if (excludesSurface(subject)) return;
  if (declaration.important || hasInteraction(nodes)) {
    return "Exclude the video surface or put generic interaction states inside :where(...) without !important.";
  }
}

export function lintPlayerStyles(css, file = "styles.css") {
  const problems = [];
  postcss.parse(css, { from: file }).walkDecls(/^(?:background(?:-color|-image)?|all)$/i, declaration => {
    if (declaration.parent.type !== "rule") return;
    const selectors = selectorParser().astSync(declaration.parent.selector);
    for (const selector of selectors.nodes) {
      const message = checkSelector(selector, declaration);
      if (message) problems.push(`${file}:${declaration.source.start.line} ${selector.toString().trim()} — ${message}`);
    }
  });
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const styles = ["app", "components"].flatMap(root =>
    readdirSync(root, { recursive: true })
      .filter(name => name.endsWith(".css") && !name.endsWith(".module.css"))
      .map(name => `${root}/${name}`)
  );
  for (const file of styles) {
    for (const message of lintPlayerStyles(readFileSync(file, "utf8"), file)) {
      console.error(message);
      process.exitCode = 1;
    }
  }
}
