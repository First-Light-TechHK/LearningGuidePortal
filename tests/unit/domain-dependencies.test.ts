import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { build } from "esbuild";

const root = resolve(__dirname, "../..");
const cache = new Map<string, string[]>();

// Let TypeScript erase type-only dependencies. Follow re-exports and literal
// dynamic imports too, since a helper can indirectly pull in a repository.
function runtimeImports(source: string, fileName: string): string[] {
  const { outputText } = ts.transpileModule(source, {
    fileName, compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return ts.preProcessFile(outputText, true, true).importedFiles.map(item => item.fileName);
}

function dependencies(file: string) {
  if (!cache.has(file)) {
    const from = resolve(root, file);
    const imports = runtimeImports(readFileSync(from, "utf8"), from);
    cache.set(file, imports.map(name => {
      if (!name.startsWith("@/") && !name.startsWith(".")) return name;
      const local = name.startsWith("@/") ? resolve(root, name.slice(2)) : resolve(dirname(from), name);
      const target = ts.resolveModuleName(local, from, {
        moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true,
      }, ts.sys).resolvedModule;
      assert.ok(target, `Unresolved module ${name} in ${file}`);
      return relative(root, target.resolvedFileName);
    }));
  }
  return cache.get(file)!;
}

function check(entry: string, forbidden: (name: string) => boolean) {
  const seen = new Set<string>();
  function visit(file: string, path: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const name of dependencies(file)) {
      assert.ok(!forbidden(name), [...path, name].join(" -> "));
      if (/\.tsx?$/.test(name)) visit(name, [...path, name]);
    }
  }
  visit(entry, [entry]);
}

test("architecture check follows runtime edges but ignores type contracts", () => {
  assert.deepEqual(runtimeImports(`
    import type { Fact } from "./types";
    export { run } from "./helper";
    export async function read(input: Fact) { return import("./late"); }
  `, "check.ts"), ["./helper", "./late"]);
});

test("playback, study and reporting decisions never depend on storage or presentation", () => {
  for (const entry of ["components/video-player/playback-policy.ts", "components/video-player/recovery-clock.ts", "modules/study/progress.ts", "modules/reporting/projection.ts"]) {
    check(entry, name => isBuiltin(name) || /^(services|repositories|app|components|react|next)(\/|$)/.test(name));
  }
});

test("session and persistence paths cannot re-enter the product facade", () => {
  for (const entry of ["services/loginSessions.ts", "repositories/productRepository.ts", "repositories/reportingRepository.ts"]) {
    check(entry, name => name === "services/productStore.ts");
  }
});

test("the reusable player ships without app aliases, routes, or course-specific dependencies", async () => {
  const { metafile } = await build({
    entryPoints: ["components/video-player/index.ts"], bundle: true, platform: "browser",
    write: false, metafile: true, outdir: "out", jsx: "automatic",
    external: ["react", "lucide-react"],
  });
  assert.ok(Object.keys(metafile.inputs).some(file => file.endsWith("VideoPlayer.tsx")));
  for (const input of Object.keys(metafile.inputs)) assert.ok(input.startsWith("components/video-player/"), input);
});
