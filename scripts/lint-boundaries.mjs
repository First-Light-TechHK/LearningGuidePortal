import ts from "typescript";
import fs, { readdirSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const runtimeScripts = /^scripts\/(?:(?:portal-(?:server|worker|dispatch|routes))\.ts|(?:install-)?access-log\.cjs)$/;
const application = /^(?:services|repositories|modules|app\/api|contracts|lib|config)\//;

function requiredFile(node, factories, loaders) {
  // Production uses createRequire(__filename) for the compiled API worker
  // and loads the unbundled access log from the project root.
  const loader = node.expression;
  if (ts.isIdentifier(loader)) {
    if (!loaders.has(loader.text)) return;
  } else if (!ts.isCallExpression(loader) || !ts.isIdentifier(loader.expression) || !factories.has(loader.expression.text)) return;
  const arg = node.arguments[0];
  if (arg && ts.isCallExpression(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === "join"
    && arg.arguments.length === 2 && ts.isStringLiteralLike(arg.arguments[1])) {
    const root = arg.arguments[0];
    if (ts.isCallExpression(root) && ts.isPropertyAccessExpression(root.expression)
      && ts.isIdentifier(root.expression.expression) && root.expression.expression.text === "process"
      && root.expression.name.text === "cwd" && !root.arguments.length) return arg.arguments[1];
  }
  return arg;
}

// Check runtime imports, including barrels. Pure type edges do not initialize a module.
function imports(source) {
  const edges = [];
  const importsOfSigner = new Set();
  const forwarded = new Set();
  const factories = new Set(["createRequire"]), loaders = new Set(["require"]);
  for (const item of source.statements) {
    if (!ts.isImportDeclaration(item) || item.importClause?.isTypeOnly
      || !["node:module", "module"].includes(item.moduleSpecifier.text)) continue;
    const named = item.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) for (const binding of named.elements) {
      if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === "createRequire") factories.add(binding.name.text);
    }
  }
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
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = node.initializer;
      if (ts.isIdentifier(init) && loaders.has(init.text)
        || ts.isCallExpression(init) && ts.isIdentifier(init.expression) && factories.has(init.expression.text)) {
        loaders.add(node.name.text);
      }
    } else if (ts.isCallExpression(node)) {
      spec = node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : requiredFile(node, factories, loaders);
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
    if (from === "scripts/portal-server.ts" && spec === "./portal-worker.cjs") spec = "./portal-worker";
    const resolved = ts.resolveModuleName(spec, path.resolve(project, from), options, host, cache).resolvedModule;
    if (!resolved) return;
    const target = key(resolved.resolvedFileName);
    if (files.has(target)) return target;
  };
}

// Resolve imported values through the same source graph, without loading the
// installed packages, tsconfig includes, or a second copy of the source tree.
// A local method called readFileSync, a type and an async API are not violations.
const guarded = {
  fs: Object.keys(fs).filter(name => name.endsWith("Sync")),
  crypto: ["scryptSync", "pbkdf2Sync", "generateKeyPairSync", "generatePrimeSync", "checkPrimeSync"],
  child_process: ["execSync", "execFileSync", "spawnSync"],
  zlib: ["gzipSync", "gunzipSync", "brotliCompressSync", "brotliDecompressSync", "deflateSync",
    "deflateRawSync", "inflateSync", "inflateRawSync", "unzipSync", "zstdCompressSync", "zstdDecompressSync"],
  pg: ["Pool", "Client"],
};

// Only these existing operations are grandfathered, once per named function.
// The legacy model-limit reader is still synchronous and should not spread.
const permitted = [
  "services/persistence/db.ts:getPool:pg.Pool",
  "services/persistence/db.ts:postgresSsl:fs.readFileSync",
  "services/persistence/db.ts:readBootstrapMigration:fs.existsSync",
  "services/persistence/db.ts:readBootstrapMigration:fs.readFileSync",
  "services/dataMigrations.ts:registeredMigrationFilenames:fs.existsSync",
  "services/dataMigrations.ts:registeredMigrationFilenames:fs.readdirSync",
  "services/openRouterModelLimits.ts:readModelLimits:fs.readFileSync",
];

function apiDeclarations() {
  let result = "interface Promise<T> { then(fn: (value: T) => void): void }\n";
  for (const [library, names] of Object.entries(guarded)) {
    const members = names.map(name => name + ":typeof " + name).join(";");
    const declarations = names.map(name => "export function " + name + "(): void;").join("");
    for (const spec of library === "pg" ? [library] : [library, "node:" + library]) {
      result += 'declare module "' + spec + '" { ' + declarations +
        (library === "pg" ? " export const native: {" + members + "}; const api: {native:typeof native;" : " const api: {") +
        members + "}; export default api; }\n" +
        'declare function require(id: "' + spec + '"): typeof import("' + spec + '");\n';
    }
  }
  return result + [
    'declare module "pg-pool" { import { Pool } from "pg"; export = Pool }',
    'declare function require(id: "pg-pool"): typeof import("pg").Pool;',
    'declare function require(id: string): unknown;',
    'declare module "node:module" { export function createRequire(id: string): typeof require }',
    'declare module "module" { export function createRequire(id: string): typeof require }',
  ].join("\n");
}

function checkOperations(sources, resolve, errors) {
  const exempt = new Set(permitted);
  const settings = { ...options, noLib: true, types: [], allowJs: true, moduleDetection: ts.ModuleDetectionKind.Force };
  const key = name => path.relative(project, name).replaceAll("\\", "/");
  const signature = ts.createSourceFile(path.join(project, "guarded.d.ts"), apiDeclarations(), ts.ScriptTarget.Latest, true);
  const files = new Map(sources);
  files.set(key(signature.fileName), signature);
  const host = {
    ...ts.createCompilerHost(settings),
    getCurrentDirectory: () => project,
    getSourceFile: name => files.get(key(name)),
    fileExists: name => files.has(key(name)),
    readFile: name => files.get(key(name))?.text,
    resolveModuleNames: (names, from) => names.map(spec => {
      const to = resolve(key(from), spec);
      return to && files.has(to) ? { resolvedFileName: path.resolve(project, to) } : undefined;
    }),
  };
  const checker = ts.createProgram([...files.keys()].map(name => path.resolve(project, name)), settings, host).getTypeChecker();
  for (const [from, source] of sources) {
    function visit(node) {
      if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
        const declaration = checker.getTypeAtLocation(node.expression).getSymbol()?.valueDeclaration;
        if (declaration?.getSourceFile() === signature && ts.isFunctionDeclaration(declaration)
          && ts.isModuleBlock(declaration.parent) && declaration.name.text !== "createRequire") {
          const library = declaration.parent.parent.name.text.replace(/^node:/, "");
          const operation = library + "." + declaration.name.text;
          const scope = ts.findAncestor(node, ts.isFunctionLike);
          const owner = scope && ts.isVariableDeclaration(scope.parent) ? scope.parent : scope;
          const site = from + ":" + (owner?.name?.text ?? "") + ":" + operation;
          if (!exempt.delete(site)) {
            const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
            const message = library === "pg" ? "use the shared PostgreSQL pool" : "blocking runtime call";
            errors.add(message + ": " + operation + " in " + from + ":" + line);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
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
  const sources = new Map();
  const pending = new Set([...files.keys()].filter(name => !name.startsWith("scripts/") || runtimeScripts.test(name)));
  const graph = new Map();
  const errors = new Set();
  const signers = new Set(["services/courseMediaSigning.ts", "services/courseCoverSigning.ts"]);
  for (const from of pending) {
    const content = files.get(from);
    const text = typeof content === "function" ? content() : content;
    const targets = [];
    const source = ts.createSourceFile(path.resolve(project, from), text, ts.ScriptTarget.Latest, true);
    sources.set(from, source);
    for (const {spec,lazy,exposesSigner,namedImport,reexports} of imports(source)) {
      const to = resolve(from, spec);
      if (!to) continue;
      pending.add(to);
      targets.push({to,lazy});
      if (lazy) unused.delete(from + " -> " + to);
      if (to === "services/persistence/s3.ts" && exposesSigner && (!signers.has(from) || !namedImport || reexports))
        errors.add("use a typed media signer: " + from);
    }
    graph.set(from, targets);
  }

  // Include only production scripts and their actual dependencies. Standalone
  // provisioning, migration and test commands have different I/O requirements.
  const backend = new Map();
  function include(name) {
    if (backend.has(name)) return;
    backend.set(name, sources.get(name));
    for (const { to } of graph.get(name)) include(to);
  }
  for (const name of graph.keys()) if (application.test(name) || runtimeScripts.test(name)) include(name);
  if (backend.size) checkOperations(backend, resolve, errors);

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
  checkLayers(/^(services|repositories|modules)\//, to => /^(app|components|basic-components)\//.test(to), "server depends on UI");
  checkLayers(runtimeScripts, to => /^(components|basic-components|app\/(?!api\/))/.test(to), "server depends on UI");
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
  for (const name of readdirSync("scripts", {recursive:true}).sort()) {
    if (!/\.[cm]?[jt]sx?$/.test(name) || /\.d\.[cm]?ts$/.test(name)) continue;
    const file = "scripts/" + name.replaceAll("\\", "/");
    files.set(file, () => readFileSync(file, "utf8"));
  }
  const errors = inspect(files, true);
  console.log("Checked application and production entry boundaries");
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
}
