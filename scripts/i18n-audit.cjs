const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const { registry, catalogueIndex, auditPackages } = require('./catalogue-audit.cjs');
const productionSource = /^(?:(?:app|basic-components|components|contracts|lib|messages|modules|repositories|services)\/|(?:client|server)\/src\/).+\.[cm]?[jt]sx?$/;
const testSource = /\.(?:test|spec)\.[jt]sx?$|\/(?:tests|__tests__|fixtures)\//;
const visibleAttributes = new Set([
  'alt', 'aria-description', 'aria-label', 'aria-valuetext', 'cancelText', 'description', 'emptyText',
  'errorMessage', 'helperText', 'label', 'loadingText', 'okText', 'placeholder', 'successMessage', 'title', 'tooltip',
]);
const properNames = new Set([
  'AI', 'API', 'CSV', 'EN', 'FAQ', 'GIF', 'Google', 'HTML', 'ID', 'Instagram', 'JPG', 'JSON', 'LaTeX',
  'Learning Guide', 'LG', 'LinkedIn', 'MB', 'PDF', 'PC', 'PNG', 'Stripe', 'USD', 'UTC', 'URL', 'XML', 'YouTube',
]);

function visibleProse(text) {
  const clean = text.trim().replace(/&(?:amp|lt|gt|nbsp|quot|apos);/g, '');
  return /\p{Script=Han}|[A-Za-z]{2,}/u.test(clean)
    && !properNames.has(clean)
    && !/^(?:https?:\/\/|mailto:|\w+[.\w+-]*@\w[\w.-]*\.\w+$)/.test(clean);
}

function compareCatalogues(english, chinese, locales = ['en-GB', 'zh-CN']) {
  const counts = [0, 0];
  const issues = [];
  const parse = (input, locale) => {
    const source = ts.parseJsonText(locale, input);
    const data = JSON.parse(input);
    function checkDuplicates(node, parts) {
      if (ts.isObjectLiteralExpression(node)) {
        const keys = new Set();
        for (const property of node.properties) {
          if (!ts.isPropertyAssignment(property)) continue;
          const key = property.name.text;
          const field = [...parts, key];
          if (keys.has(key)) issues.push({ kind: 'duplicate key', locale, path: field.join('.') });
          keys.add(key);
          checkDuplicates(property.initializer, field);
        }
      } else if (ts.isArrayLiteralExpression(node)) {
        node.elements.forEach((item, index) => checkDuplicates(item, [...parts, String(index)]));
      } else {
        ts.forEachChild(node, child => checkDuplicates(child, parts));
      }
    }
    checkDuplicates(source, []);
    return data;
  };
  const data = [english, chinese].map((input, index) => input === undefined ? undefined : parse(input, locales[index]));
  const type = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const isBranch = kind => kind === 'object' || kind === 'array';
  const variables = text => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(([, key]) => key))].sort();
  function inspect(left, right, fields, count) {
    const kinds = [type(left), type(right)];
    if (count) kinds.forEach((kind, index) => { if (!isBranch(kind) && kind !== 'undefined') counts[index]++; });
    const key = fields.join('.') || '<catalogue>';
    if (kinds[0] !== kinds[1]) {
      issues.push({ kind: kinds.includes('undefined') ? 'missing key' : 'type mismatch', path: key, types: kinds });
    } else if (kinds[0] === 'string') {
      if (!left.trim() || !right.trim()) issues.push({ kind: 'blank message', path: key });
      const enArgs = variables(left);
      const zhArgs = variables(right);
      if (enArgs.join(',') !== zhArgs.join(',')) issues.push({ kind: 'placeholder mismatch', path: key, english: enArgs, chinese: zhArgs });
    }
    if (isBranch(kinds[0]) || isBranch(kinds[1])) {
      const en = isBranch(kinds[0]) ? left : {};
      const zh = isBranch(kinds[1]) ? right : {};
      for (const child of new Set([...Object.keys(en), ...Object.keys(zh)])) {
        inspect(Object.hasOwn(en, child) ? en[child] : undefined,
          Object.hasOwn(zh, child) ? zh[child] : undefined, [...fields, child], true);
      }
    }
  }
  const namespaces = data.map(value => value && typeof value === 'object' ? Object.keys(value).length : 0);
  inspect(...data, [], false);
  return { counts, namespaces, issues };
}

function inspectSource(file, text) {
  const findings = [];
  const imports = [];
  const references = [];
  const unresolved = [];
  const stats = { jsxText: 0, textAttributes: 0, jsxExpressions: 0, formatters: 0, errorAssignments: 0, pairedCalls: 0 };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const report = (kind, node, value = node.getText(source)) => {
    findings.push({ kind, file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
      text: value.trim().replace(/\s+/g, ' ') });
  };
  const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;
  const rawError = value => /\?*\.(?:error|message)\b/.test(value) && !/\b(?:serverText|localizedError|helpdeskErrorMessage)\s*\(/.test(value);
  function textValue(node) {
    if (!node) return;
    const value = literal(node);
    if (value !== undefined) {
      if (visibleProse(value)) report('direct UI literal', node, value);
    } else if (ts.isTemplateExpression(node)) {
      const fixedText = [node.head.text, ...node.templateSpans.map(span => span.literal.text)].join(' ');
      if (visibleProse(fixedText)) report('direct UI literal', node);
    } else if (ts.isParenthesizedExpression(node)) {
      textValue(node.expression);
    } else if (ts.isConditionalExpression(node)) {
      const a = literal(node.whenTrue);
      const b = literal(node.whenFalse);
      if (a && b && /locale|language|isZh|\bzh\b|isChinese/i.test(node.condition.getText(source))
        && /\p{Script=Han}/u.test(a) !== /\p{Script=Han}/u.test(b)) {
        report('paired UI copy', node);
      } else {
        textValue(node.whenTrue);
        textValue(node.whenFalse);
      }
    } else if (ts.isBinaryExpression(node) && [
      ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.PlusToken, ts.SyntaxKind.QuestionQuestionToken,
    ].includes(node.operatorToken.kind)) {
      if (node.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken) textValue(node.left);
      textValue(node.right);
    } else if (ts.isPropertyAccessExpression(node)) {
      if (/^(?:status|state|code|type|role|mode|kind|eventType|reason)$/.test(node.name.text)) report('possible raw code label', node);
      const value = node.getText(source).replaceAll('?.', '.');
      if (/^(?:(?:error|requestError|networkError|cause)|(?:body|payload|response|json)\.error)\.message$/.test(value)) report('direct raw error', node);
      else if (rawError(value)) report('possible raw error', node);
    }
  }
  // Locally bound t(key) wrappers add their own prefix. Only the raw
  // dictionary function has the unambiguous t(locale, key) contract.
  const directT = source.statements.some(statement => ts.isImportDeclaration(statement)
    && /(?:^|\/)i18n\/messages$/.test(literal(statement.moduleSpecifier) ?? '')
    && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)
    && statement.importClause.namedBindings.elements.some(item => item.name.text === 't'));
  const site = node => ({ file, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
  function visit(node) {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const id = literal(node.moduleSpecifier);
      if (id?.endsWith('.json')) {
        const target = id.startsWith('@/') ? id.slice(2) : path.posix.join(path.posix.dirname(file), id);
        imports.push({ target, ...site(node) });
      }
    }
    if (ts.isJsxText(node)) {
      stats.jsxText++;
      const element = node.parent?.openingElement?.tagName?.getText(source);
      if (element !== 'style' && element !== 'script' && visibleProse(node.getText(source))) report('direct UI literal', node);
    }
    if (ts.isJsxAttribute(node) && visibleAttributes.has(node.name.getText(source))) {
      stats.textAttributes++;
      const input = node.initializer;
      if (input) textValue(ts.isJsxExpression(input) ? input.expression : input);
    }
    if (ts.isJsxExpression(node) && !ts.isJsxAttribute(node.parent)) {
      stats.jsxExpressions++;
      textValue(node.expression);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression.getText(source);
      const args = node.arguments ?? [];
      if (/\.(?:toLocaleString|toLocaleDateString|toLocaleTimeString)$|^Intl\.(?:DateTimeFormat|NumberFormat|ListFormat|RelativeTimeFormat)$/.test(callee)) {
        stats.formatters++;
        if (!args[0] || args[0].getText(source) === 'undefined') report('ambient locale formatter', node);
        else if (literal(args[0])) report('fixed locale formatter', node);
      }
      if (/^set\w*(?:Error|Problem)\w*$/i.test(callee)) {
        stats.errorAssignments++;
        if (args[0] && rawError(args[0].getText(source))) report('possible raw error', node);
      }
      if (callee === 'L') {
        stats.pairedCalls++;
        report('paired inline call', node);
      }
      const bundle = { getMessages: '{locale}', getCourseManagementMessages: 'course-management/{locale}', lessonMessages: 'lesson-authoring-{locale}' };
      if (callee === 't' || Object.hasOwn(bundle, callee)) {
        const schema = callee === 't' ? '{locale}' : bundle[callee];
        let key = callee === 't' ? literal(args[1]) : undefined;
        if (callee !== 't') {
          const segments = [];
          let cursor = node;
          while (ts.isPropertyAccessExpression(cursor.parent) && cursor.parent.expression === cursor) {
            cursor = cursor.parent;
            segments.push(cursor.name.text);
          }
          if (segments.length) key = segments.join('.');
        }
        if (callee === 't' && directT && !key && args.length === 1) key = literal(args[0]);
        if (key !== undefined) references.push({ schema, key, direct: callee === 't' && directT, ...site(node) });
        else unresolved.push({ callee, ...site(node) });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { findings, stats, imports, references, unresolved };
}

const blocking = new Set(['direct UI literal', 'direct raw error', 'ambient locale formatter', 'paired inline call', 'paired UI copy']);

function newFindings(current, base, onlyBlocking = true) {
  const identity = finding => JSON.stringify([finding.kind, finding.file, finding.text]);
  const occurrences = new Map();
  for (const finding of base) {
    const key = identity(finding);
    occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
  }
  return current.filter(finding => {
    if (onlyBlocking && !blocking.has(finding.kind)) return false;
    const key = identity(finding);
    const previous = occurrences.get(key) ?? 0;
    if (previous) occurrences.set(key, previous - 1);
    return previous === 0;
  });
}

function run() {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(file => file && existsSync(path.join(root, file)));
  const sources = [...new Set(files)].filter(file => productionSource.test(file) && !testSource.test(file));
  const read = file => readFileSync(path.join(root, file), 'utf8');
  const config = registry(files, read);
  const imports = new Map();
  const references = new Map();
  const unresolved = [];
  const append = (index, key, item) => {
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(item);
  };
  const stats = { files: sources.length, jsxFiles: sources.filter(file => /\.[jt]sx$/.test(file)).length };
  const results = [];
  for (const file of sources) {
    const inspected = inspectSource(file, read(file));
    results.push(...inspected.findings);
    for (const { target, ...site } of inspected.imports) append(imports, target, site);
    for (const { schema, key, ...site } of inspected.references) {
      const name = path.posix.join(config.directory, schema + '.json');
      if (!references.has(name)) references.set(name, new Map());
      append(references.get(name), key, site);
    }
    unresolved.push(...inspected.unresolved);
    for (const [key, count] of Object.entries(inspected.stats)) stats[key] = (stats[key] ?? 0) + count;
  }
  const baseFlag = process.argv.indexOf('--base');
  const base = baseFlag > 0 ? process.argv[baseFlag + 1] : undefined;
  let revision = null;
  let previousFiles = new Set();
  let additions = new Set();
  if (baseFlag > 0) {
    if (!base) throw new Error('--base requires a Git revision');
    revision = git('rev-parse', '--verify', `${/^0+$/.test(base) ? 'HEAD^' : base}^{commit}`).trim();
    previousFiles = new Set(git('ls-tree', '-r', '--name-only', '-z', revision).split('\0'));
    const changed = new Set(git('diff', '--name-only', '-z', revision, '--').split('\0'));
    const candidates = results.filter(result => changed.has(result.file) || !previousFiles.has(result.file));
    const previous = [...new Set(candidates.map(candidate => candidate.file))]
      .filter(file => previousFiles.has(file))
      .flatMap(file => inspectSource(file, git('show', `${revision}:${file}`)).findings);
    additions = new Set(newFindings(candidates, previous, false));
  }
  const index = catalogueIndex(config, files, previousFiles, imports);
  const catalogues = auditPackages(config, index, read, compareCatalogues, references);
  for (const catalogue of catalogues) {
    const keys = new Set(catalogue.leaves.map(leaf => leaf.path));
    for (const [key, sites] of references.get(catalogue.name) ?? []) {
      if (keys.has(key)) continue;
      for (const { direct, ...site } of sites) {
        if (!direct) unresolved.push({ ...site, reason: 'namespace or unmatched literal' });
      }
    }
  }
  const findings = results.map(item => ({
    file: item.file, line: item.line, kind: item.kind, blocking: blocking.has(item.kind),
    origin: !base ? 'uncompared' : additions.has(item) ? 'new' : 'existing',
  }));
  const regressions = findings.filter(item => item.blocking && item.origin === 'new');
  if (process.argv.includes('--json')) {
    const audit = {
      command: ['node', 'scripts/i18n-audit.cjs', ...(base ? ['--base', base] : []), '--json'],
      head: git('rev-parse', 'HEAD').trim(),
    };
    console.log(JSON.stringify({ audit, base: revision, config, catalogues, stats, findings, regressions, unresolved, issues: index.issues }));
  } else {
    for (const catalogue of catalogues) {
      console.log(`${catalogue.name}: ${catalogue.counts.join('/')} ${config.locales.join('/')} leaves, ${catalogue.issues.length} issue(s)`);
      for (const issue of catalogue.issues) console.error(JSON.stringify(issue));
    }
    for (const issue of index.issues) console.error(JSON.stringify(issue));
    const totals = {};
    for (const finding of results) totals[finding.kind] = (totals[finding.kind] ?? 0) + 1;
    console.log('Full source scan:', stats, totals);
    for (const issue of regressions) console.error(`${issue.file}:${issue.line}: ${issue.kind}`);
  }
  if (index.issues.length || catalogues.length === 0 || catalogues.some(entry => entry.issues.length) || regressions.length > 0) process.exitCode = 1;
}

if (require.main === module) run();
module.exports = { compareCatalogues, inspectSource, newFindings };
