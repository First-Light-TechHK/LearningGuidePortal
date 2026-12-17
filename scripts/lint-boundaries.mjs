import ts from "typescript";
import { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

// Check runtime imports, including barrels. Pure type edges do not initialize a module.
function imports(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const edges = [];
  const importsOfSigner = new Set();
  const forwarded = new Set();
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
      if (bindings && ts.isNamedImports(bindings)) {
        exposesSigner = bindings.elements.some(referencesSigner);
        for (const item of bindings.elements.filter(referencesSigner)) importsOfSigner.add(item.name.text);
      }
      spec = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node)) {
      const clause = node.exportClause;
      if (node.isTypeOnly || (clause && ts.isNamedExports(clause)
        && clause.elements.length && clause.elements.every(s => s.isTypeOnly))) return;
      exposesSigner = !clause || !ts.isNamedExports(clause) || clause.elements.some(referencesSigner);
      if (!node.moduleSpecifier && clause && ts.isNamedExports(clause)) {
        for (const item of clause.elements) if (!item.isTypeOnly) forwarded.add((item.propertyName ?? item.name).text);
      }
      spec = node.moduleSpecifier;
    } else if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) {
      forwarded.add(node.expression.text);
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
      lazy = node.expression.kind === ts.SyntaxKind.ImportKeyword && Boolean(ts.findAncestor(node, ts.isFunctionLike));
    }
    if (spec && ts.isStringLiteralLike(spec)) edges.push({
      spec: spec.text, lazy, exposesSigner,
      namedImport: ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings),
    });
    ts.forEachChild(node, visit);
  }
  visit(source);
  const reexports = Array.from(importsOfSigner).some(name => forwarded.has(name));
  return edges.map(edge => ({ ...edge, reexports }));
}

const project = fileURLToPath(new URL("../", import.meta.url));
const config = ts.readConfigFile(path.join(project, "tsconfig.json"), ts.sys.readFile);
if (config.error) throw new Error(String(config.error.messageText));
const { options } = ts.parseJsonConfigFileContent(config.config, { ...ts.sys, readDirectory: () => [] }, project);

// Use the compiler's path mappings, baseUrl, extension substitutions and
// directory resolution. Test fixture graphs never see the real source tree.
function resolver(files) {
  const key = file => path.relative(project, file).replaceAll("\\", "/");
  const host = {
    fileExists: file => files.has(key(file)),
    readFile: file => files.get(key(file)),
  };
  const cache = ts.createModuleResolutionCache(project, name => name, options);
  return (from, spec) => {
    const resolved = ts.resolveModuleName(spec, path.resolve(project, from), options, host, cache).resolvedModule;
    if (!resolved) return;
    const target = key(resolved.resolvedFileName);
    if (files.has(target)) return target;
  };
}

// Existing deferred entry points intentionally load only after initialisation.
// A static import in their place still fails. No other delayed edge is exempt.
const deferred = new Set([
  "services/courseStore.ts -> services/scienceSeed.ts",
  "services/productStore.ts -> services/adminCourseMirror.ts",
  "services/productStore.ts -> services/courseMedia.ts",
  "services/notifications/email.ts -> modules/group-study/runtime.ts",
]);

export function inspect(files, auditDeferred = false) {
  files = new Map(Array.from(files, ([name, text]) => [name.replaceAll("\\", "/"), text]));
  const unused = new Set(deferred);
  const resolve = resolver(files);
  const graph = new Map();
  const errors = new Set();
  const signers = new Set(["services/courseMediaSigning.ts", "services/courseCoverSigning.ts"]);
  for (const [from, text] of files) {
    const targets = [];
    for (const {spec,lazy,exposesSigner,namedImport,reexports} of imports(from, text)) {
      const to = resolve(from, spec);
      if (!to) continue;
      targets.push({to,lazy});
      if (lazy) unused.delete(from + " -> " + to);
      if (to === "services/persistence/s3.ts" && exposesSigner && (!signers.has(from) || !namedImport || reexports))
        errors.add("use a typed media signer: " + from);
    }
    graph.set(from, targets);
  }

  // Traverse lazily loaded edges too: a barrel must not hide a forbidden path.
  function checkLayers(roots, forbidden, label) {
    const visited = new Set();
    function trace(file, chain) {
      if (visited.has(file)) return;
      visited.add(file);
      for (const { to } of graph.get(file)) {
        if (forbidden(to)) errors.add(label + ": " + [...chain, to].join(" -> "));
        else trace(to, [...chain, to]);
      }
    }
    for (const name of graph.keys()) if (roots.test(name)) trace(name, [name]);
  }
  checkLayers(/^contracts\//, to => /^(services|app|components|basic-components|repositories)\//.test(to), "contract depends on runtime implementation");
  checkLayers(/^(services|repositories)\//, to => /^(app|components|basic-components)\//.test(to), "server depends on UI");
  checkLayers(/^services\/courseDirectories\.ts$/, to => /Store\.ts$/.test(to) && to !== "services/fileStore.ts", "directory helper depends on store");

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
  if (auditDeferred) for (const key of unused) errors.add("stale deferred exception: " + key);
  return [...errors];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = new Map();
  for (const dir of ["services","lib","contracts","components","app","modules","repositories","db","config","basic-components"]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir,{recursive:true}).sort()) {
      if (!/\.[cm]?[jt]sx?$/.test(name) || name.endsWith(".d.ts")) continue;
      const file = path.join(dir, name);
      files.set(file, readFileSync(file,"utf8"));
    }
  }
  const errors = inspect(files, true);
  console.log("Checked " + files.size + " application modules");
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
}
