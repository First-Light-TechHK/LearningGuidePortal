import ts from "typescript";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { posix as path } from "node:path";
import { pathToFileURL } from "node:url";

// Check runtime imports, including barrels. Pure type edges do not initialize a module.
function imports(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const edges = [];
  function visit(node) {
    let spec;
    let lazy = false;
    let exposesSigner = false;
    const signer = "signCourseMediaUrl";
    const referencesSigner = element => !element.isTypeOnly && (element.propertyName ?? element.name).text === signer;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause, bindings = clause?.namedBindings;
      if (clause?.isTypeOnly || (!clause?.name && bindings && ts.isNamedImports(bindings)
        && bindings.elements.length && bindings.elements.every(s => s.isTypeOnly))) return;
      if (bindings && ts.isNamespaceImport(bindings)) exposesSigner = true;
      if (bindings && ts.isNamedImports(bindings)) exposesSigner = bindings.elements.some(referencesSigner);
      spec = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      if (node.isTypeOnly || (clause && ts.isNamedExports(clause)
        && clause.elements.length && clause.elements.every(s => s.isTypeOnly))) return;
      exposesSigner = !clause || !ts.isNamedExports(clause) || clause.elements.some(referencesSigner);
      spec = node.moduleSpecifier;
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
      spec = node.moduleReference.expression;
      exposesSigner = true;
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) {
      spec = node.arguments[0];
      const expression = ts.isAwaitExpression(node.parent) ? node.parent : node;
      const parent = expression.parent;
      exposesSigner = ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)
        ? parent.name.elements.some(e => e.dotDotDotToken || (e.propertyName ?? e.name).text === signer)
        : !ts.isPropertyAccessExpression(parent) || parent.name.text === signer;
      lazy = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    }
    if (spec && ts.isStringLiteralLike(spec)) edges.push({ spec: spec.text, lazy, exposesSigner });
    ts.forEachChild(node, visit);
  }
  visit(source);
  return edges;
}

function resolve(files, from, spec) {
  if (!spec.startsWith(".") && !spec.startsWith("@/")) return;
  const base = spec.startsWith("@/") ? path.normalize(spec.slice(2)) : path.join(path.dirname(from), spec);
  const stem = base.replace(/\.[mc]?jsx?$/, "");
  return [base, ...["ts","tsx","js","jsx","mjs","cjs","mts","cts"].flatMap(ext => [stem+"."+ext, stem+"/index."+ext])].find(name => files.has(name));
}

// Existing deferred entry points intentionally load only after initialisation.
// A static import in their place still fails. No other delayed edge is exempt.
const deferred = new Set([
  "services/courseStore.ts -> services/scienceSeed.ts",
  "services/productStore.ts -> services/courseSource.ts",
  "services/productStore.ts -> services/adminCourseMirror.ts",
  "services/productStore.ts -> services/courseMedia.ts",
  "services/notifications/email.ts -> modules/group-study/runtime.ts",
]);

export function inspect(files) {
  const graph = new Map();
  const errors = new Set();
  const signers = new Set(["services/courseMediaSigning.ts", "services/courseCoverSigning.ts"]);
  for (const [from, text] of files) {
    const targets = [];
    for (const {spec,lazy,exposesSigner} of imports(from, text)) {
      const to = resolve(files, from, spec);
      if (!to) continue;
      targets.push({to,lazy});
      if (from.startsWith("contracts/") && /^(services|app|components|repositories)\//.test(to))
        errors.add("contract depends on runtime implementation: " + from + " -> " + to);
      if (/^(services|repositories)\//.test(from) && /^(app|components)\//.test(to))
        errors.add("server depends on UI: " + from + " -> " + to);
      if (from === "services/courseDirectories.ts" && /Store\.ts$/.test(to) && to !== "services/fileStore.ts")
        errors.add("directory helper depends on store: " + to);
      if (to === "services/persistence/s3.ts" && !signers.has(from) && exposesSigner)
        errors.add("use a typed media signer: " + from);
    }
    graph.set(from, targets);
  }

  const stack = [], active = new Set(), seen = new Set();
  function visit(file) {
    if (active.has(file)) {
      errors.add("runtime cycle: " + [...stack.slice(stack.indexOf(file)),file].join(" -> "));
      return;
    }
    if (seen.has(file)) return;
    seen.add(file); active.add(file); stack.push(file);
    for (const {to,lazy} of graph.get(file)) if (!lazy || !deferred.has(file + " -> " + to)) visit(to);
    active.delete(file); stack.pop();
  }
  for (const file of graph.keys()) visit(file);
  return [...errors];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = new Map();
  for (const dir of ["services","lib","contracts","components","app","modules","repositories"]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir,{recursive:true}).sort()) {
      if (!/\.[cm]?[jt]sx?$/.test(name) || name.endsWith(".d.ts")) continue;
      const file = path.join(dir, name);
      files.set(file, readFileSync(file,"utf8"));
    }
  }
  const errors = inspect(files);
  console.log("Checked " + files.size + " application modules");
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
}
