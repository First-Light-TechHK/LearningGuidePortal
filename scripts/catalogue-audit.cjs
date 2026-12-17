const path = require('node:path').posix;
const ts = require('typescript');

function readLocales(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const fail = reason => { throw new Error(`${file}: ${reason}`); };
  if (source.parseDiagnostics.length) fail('invalid TypeScript syntax');
  const constants = new Map();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)
      || !statement.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const field of statement.declarationList.declarations) {
      if (!ts.isIdentifier(field.name)) continue;
      const key = field.name.text.toLowerCase().replaceAll('_', '');
      if (key !== 'locales' && key !== 'defaultlocale') continue;
      if (constants.has(key)) fail('duplicate locale configuration');
      let value = field.initializer;
      while (value && (ts.isAsExpression(value) || ts.isParenthesizedExpression(value) || ts.isSatisfiesExpression(value))) {
        value = value.expression;
      }
      constants.set(key, value);
    }
  }
  const array = constants.get('locales');
  const fallback = constants.get('defaultlocale');
  if (!array || !ts.isArrayLiteralExpression(array) || !array.elements.length) fail('expected nonempty locale array literal');
  const locales = array.elements.map(node => {
    if (!ts.isStringLiteral(node) || !/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(node.text)) fail('invalid locale literal');
    return node.text;
  });
  if (new Set(locales).size !== locales.length) fail('duplicate locale');
  if (!fallback || !ts.isStringLiteral(fallback) || !locales.includes(fallback.text)) fail('invalid default locale');
  return { file, locales, defaultLocale: fallback.text };
}

function registry(files, read) {
  const entries = ['lib/i18n/config.ts', 'client/src/backoffice/lib/i18n/config.ts'].filter(file => files.includes(file));
  if (entries.length !== 1) throw new Error('Expected one application locale configuration');
  const config = readLocales(entries[0], read(entries[0]));
  const server = 'server/src/backoffice/lib/i18n/config.ts';
  if (files.includes(server)) {
    const other = readLocales(server, read(server));
    if (config.defaultLocale !== other.defaultLocale || config.locales.join() !== other.locales.join()) {
      throw new Error('Client and server locale configurations differ');
    }
    config.serverFile = server;
  }
  return { ...config, directory: path.join(path.dirname(config.file), '../../messages') };
}

// Loader imports and previous Git paths remain evidence even if both files
// in a namespace disappear. Do not use the application's fallback resolver.
function catalogueIndex(config, files, previous, imports) {
  const { directory, locales } = config;
  const names = new Set([`${directory}/{locale}.json`]);
  const issues = [];
  const unexpected = new Set();
  const current = new Set(files);
  for (const file of new Set([...files, ...previous, ...imports.keys()])) {
    if (!file.startsWith(directory + '/') || !file.endsWith('.json')) continue;
    const stem = path.basename(file, '.json');
    const locale = locales.find(value => stem === value || stem.endsWith('-' + value));
    if (!locale) {
      if (current.has(file) || imports.has(file)) unexpected.add(file);
      continue;
    }
    names.add(path.join(path.dirname(file), stem.slice(0, -locale.length) + '{locale}.json'));
  }
  for (const file of unexpected) issues.push({ kind: 'undeclared locale', file });
  const packages = [...names].sort().map(name => ({
    name,
    files: locales.map(locale => {
      const file = name.replace('{locale}', locale);
      const loaders = imports.get(file) ?? [];
      return { locale, file, exists: current.has(file), loaders };
    }),
  }));
  return { packages, issues };
}

function auditPackages(config, index, read, compare, references) {
  return index.packages.map(({ name, files }) => {
    const issues = [];
    const leaves = [];
    const inputs = new Map();
    const counts = [];
    const namespaces = [];
    for (const { locale, file, exists, loaders } of files) {
      if (!exists) issues.push({ kind: 'missing catalogue', locale, file });
      if (!loaders.length) issues.push({ kind: 'unimported catalogue', locale, file });
      const start = leaves.length;
      let data;
      if (exists) {
        const input = read(file);
        try {
          data = JSON.parse(input);
          inputs.set(locale, input);
        } catch {
          issues.push({ kind: 'invalid JSON', locale, file });
        }
      }
      const walk = (value, parts) => {
        const key = parts.join('.');
        if (value !== null && typeof value === 'object') {
          const keys = Object.keys(value);
          if (!keys.length && !Array.isArray(value)) issues.push({ kind: 'empty namespace', locale, path: key });
          for (const child of keys) walk(value[child], [...parts, child]);
          return;
        }
        const type = value === null ? 'null' : typeof value;
        const placeholders = [];
        if (type !== 'string') issues.push({ kind: 'non-string message', locale, path: key });
        else {
          for (const [, token] of value.matchAll(/\{(\w+)\}/g)) placeholders.push(token);
          if (/[{}]/.test(value.replace(/\{\w+\}/g, ''))) issues.push({ kind: 'invalid placeholder', locale, path: key });
          if (!value.trim()) issues.push({ kind: 'blank message', locale, path: key });
        }
        const sites = references.get(name)?.get(key) ?? [];
        leaves.push({ locale, path: key, type, placeholders, usage: sites.length ? 'literal-reference' : 'unresolved', sites });
      };
      if (data !== undefined) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) issues.push({ kind: 'invalid catalogue root', locale, file });
        else walk(data, []);
      }
      if (exists && leaves.length === start) issues.push({ kind: 'empty catalogue', locale, file });
      counts.push(leaves.length - start);
      namespaces.push(data && typeof data === 'object' ? Object.keys(data).length : 0);
    }
    const keys = new Set(leaves.map(leaf => leaf.path));
    for (const [key, sites] of references.get(name) ?? []) {
      if (keys.has(key)) continue;
      for (const { direct, ...site } of sites) {
        if (direct) issues.push({ kind: 'missing literal key', ...site });
      }
    }
    const primary = config.defaultLocale;
    const others = config.locales.filter(locale => locale !== primary);
    for (const locale of others.length ? others : [primary]) {
      const result = compare(inputs.get(primary), inputs.get(locale), [primary, locale]);
      for (const issue of result.issues) issues.push(issue.locale ? issue : { ...issue, locale });
    }
    const unique = [...new Map(issues.map(issue => [JSON.stringify(issue), issue])).values()];
    return { name, files, counts, namespaces, issues: unique, leaves };
  });
}

module.exports = { registry, readLocales, catalogueIndex, auditPackages };
