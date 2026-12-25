import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import ts from 'typescript';

const REPO_ROOT = process.cwd();
const SRC_ROOT = join(REPO_ROOT, 'src');
const ORACLE_ROOT = join(REPO_ROOT, 'src/lib/oracles');
const API_ONCHAIN_ROUTE = join(REPO_ROOT, 'src/app/api/oracles/on-chain/route.ts');

function runtimeSourceFiles(dir: string, extensions = ['.ts']): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      result.push(...runtimeSourceFiles(path, extensions));
    } else if (
      extensions.some((ext) => entry.name.endsWith(ext)) &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.endsWith('.test.tsx') &&
      !entry.name.endsWith('.d.ts')
    ) {
      result.push(path);
    }
  }
  return result;
}

function relPath(path: string): string {
  return relative(REPO_ROOT, path).split(sep).join('/');
}

function parseAst(code: string, fileName = 'sample.ts'): ts.SourceFile {
  return ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function lookupLocalInitializer(identifier: ts.Identifier): ts.Expression | undefined {
  let current: ts.Node | undefined = identifier.parent;
  while (current) {
    const statements: readonly ts.Statement[] | undefined =
      ts.isSourceFile(current) || ts.isBlock(current)
        ? current.statements
        : ts.isCaseClause(current)
          ? current.statements
          : undefined;
    if (statements) {
      for (const statement of statements) {
        if (statement.pos > identifier.pos) break;
        if (ts.isVariableStatement(statement)) {
          for (const decl of statement.declarationList.declarations) {
            if (
              ts.isIdentifier(decl.name) &&
              decl.name.text === identifier.text &&
              decl.initializer
            ) {
              return decl.initializer;
            }
          }
        }
      }
    }
    current = current.parent;
  }
  return undefined;
}

function isDeclarationNamePosition(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ts.isImportSpecifier(parent)) return true;
  return false;
}

function resolveLocalExpression(
  expr: ts.Expression,
  depth = 0,
  seen = new Set<string>()
): ts.Expression {
  if (ts.isIdentifier(expr) && depth < 5 && !seen.has(expr.text)) {
    const init = lookupLocalInitializer(expr);
    if (init) {
      const nextSeen = new Set(seen);
      nextSeen.add(expr.text);
      return resolveLocalExpression(init, depth + 1, nextSeen);
    }
  }
  return expr;
}

function collectReferencedIdentifiers(
  root: ts.Node,
  depth = 0,
  seen = new Set<string>()
): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) {
      names.add(node.text);
      if (!isDeclarationNamePosition(node) && depth < 5 && !seen.has(node.text)) {
        const init = lookupLocalInitializer(node);
        if (init && (ts.isIdentifier(init) || ts.isPropertyAccessExpression(init))) {
          const nextSeen = new Set(seen);
          nextSeen.add(node.text);
          const bindingNames = collectReferencedIdentifiers(init, depth + 1, nextSeen);
          for (const name of bindingNames) names.add(name);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return names;
}

function isStringKeyConstruction(expr: ts.Expression): boolean {
  if (ts.isTemplateExpression(expr) || ts.isStringLiteral(expr)) return true;
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isStringKeyConstruction(expr.left) || isStringKeyConstruction(expr.right);
  }
  if (
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === 'JSON' &&
    expr.expression.name.text === 'stringify'
  ) {
    return true;
  }
  return false;
}

function isCallTo(node: ts.Node, name: string): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ((ts.isIdentifier(node.expression) && node.expression.text === name) ||
      (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === name))
  );
}

/**
 * Cache/dedupe/inflight keys built from strings (including template literals,
 * `+` concatenation, JSON.stringify, local variable forwarding and
 * feedCacheKey arguments). String-built keys that reference a symbol but no
 * provider-native feed / contract / pool / signal identity are offenders.
 */
function findCacheKeyIdentityOffenders(rel: string, code: string): string[] {
  const outOfScope = new Set([
    'src/lib/oracles/utils/performanceMetricsCalculator.ts',
    'src/lib/oracles/services/diaNetworkService.ts',
    'src/lib/oracles/feedCadence.ts',
    // Generic container: its key is composed by callers (checked at call sites).
    'src/lib/oracles/feedObservationCache.ts',
  ]);
  if (
    outOfScope.has(rel) ||
    rel.startsWith('src/lib/oracles/constants/') ||
    rel.includes('/feedDiscovery/')
  ) {
    return [];
  }

  const sourceFile = parseAst(code);
  const identityToken =
    /feedId|feedHash|priceId|address|contract|pairIndex|pool|signalId|assetId|nativeFeedId|dapiName/i;
  const offenders: string[] = [];
  const reported = new Set<number>();

  const checkCandidate = (label: string, expr: ts.Expression, forceSymbolCheck = false) => {
    const resolved = resolveLocalExpression(expr);
    if (!forceSymbolCheck && !isStringKeyConstruction(resolved)) return;
    const names = collectReferencedIdentifiers(resolved);
    const referencesSymbol = [...names].some((name) => /symbol/i.test(name));
    if (!referencesSymbol) return;
    if (![...names].some((name) => identityToken.test(name))) {
      if (reported.has(resolved.pos)) return;
      reported.add(resolved.pos);
      offenders.push(`${rel}: ${label} (${resolved.getText(sourceFile).slice(0, 120)})`);
    }
  };

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (/(?:cachekey|dedupekey|inflightkey)$/i.test(node.name.text)) {
        checkCandidate(`variable ${node.name.text}`, node.initializer);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ['get', 'set', 'has', 'delete'].includes(node.expression.name.text)
    ) {
      const receiver = node.expression.expression.getText(sourceFile);
      if (/cache|inflight|pending|entries|map|dedupe/i.test(receiver) && node.arguments[0]) {
        checkCandidate(`.${node.expression.name.text} key`, node.arguments[0]);
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'read' &&
      node.arguments[0] &&
      ts.isObjectLiteralExpression(node.arguments[0])
    ) {
      for (const prop of node.arguments[0].properties) {
        if (
          ts.isPropertyAssignment(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === 'key'
        ) {
          checkCandidate('cache read key option', prop.initializer);
        }
      }
    }
    if (isCallTo(node, 'feedCacheKey') && node.arguments[0]) {
      checkCandidate('feedCacheKey identity', node.arguments[0], true);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return offenders;
}

const FORBIDDEN_STATIC_CONSTANTS = new Set([
  'SUPRA_PAIR_INDEX_MAP',
  'WINKLINK_PRICE_FEEDS',
  'REFLECTOR_DEFAULT_DECIMALS',
  'REFLECTOR_ASSET_CONTRACT_MAP',
  'DIA_ASSET_MAPPING',
  'FLARE_SYMBOL_TO_FEED_ID',
]);

/**
 * Full-repository AST check for forbidden static symbol->identity fallback
 * tables. Comments and string literals never match; aliased imports and
 * namespace property accesses do. Definition files and Registry discovery
 * catalog builders are the only legitimate consumers.
 */
function findStaticIdentityConstantOffenders(rel: string, code: string): string[] {
  if (
    rel.startsWith('src/lib/oracles/constants/') ||
    rel.startsWith('src/lib/oracles/services/feedDiscovery/') ||
    rel.includes('/__tests__/') ||
    /\.(test|spec)\.tsx?$/.test(rel)
  ) {
    return [];
  }
  if (
    !/SUPRA_PAIR_INDEX_MAP|WINKLINK_PRICE_FEEDS|REFLECTOR_DEFAULT_DECIMALS|REFLECTOR_ASSET_CONTRACT_MAP|REFLECTOR_CRYPTO_CONTRACT|DIA_ASSET_MAPPING|FLARE_SYMBOL_TO_FEED_ID/.test(
      code
    )
  ) {
    return [];
  }
  const sourceFile = parseAst(code, rel);
  const offenders: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && FORBIDDEN_STATIC_CONSTANTS.has(node.text)) {
      offenders.push(`${rel} references static identity constant ${node.text}`);
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
      node.right.getText(sourceFile).includes('REFLECTOR_CRYPTO_CONTRACT')
    ) {
      offenders.push(`${rel} uses REFLECTOR_CRYPTO_CONTRACT as a fallback identity`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return offenders;
}

function hasRealCall(sourceFile: ts.SourceFile, name: string): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (isCallTo(node, name)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function findSharedReadLayerOffenders(code: string): string[] {
  const sourceFile = parseAst(code, 'readPublicFeedPrice.ts');
  const offenders: string[] = [];
  if (!hasRealCall(sourceFile, 'verifyRegisteredPriceIdentity')) {
    offenders.push('missing verifyRegisteredPriceIdentity() call');
  }
  if (!hasRealCall(sourceFile, 'annotateUnknownObservation')) {
    offenders.push('missing annotateUnknownObservation() call');
  }
  const visit = (node: ts.Node) => {
    if (ts.isConditionalExpression(node)) {
      const condText = node.condition.getText(sourceFile);
      if (condText.includes('sourceType') && condText.includes('unknown')) {
        // Never return raw value on the unknown branch: it must go through
        // annotateUnknownObservation (or another wrapping call).
        if (!ts.isCallExpression(node.whenTrue)) {
          offenders.push('unknown sourceType branch returns unannotated value');
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return offenders;
}

function findDatabaseOperationsOffenders(code: string): string[] {
  const sourceFile = parseAst(code, 'databaseOperations.ts');
  const properties = new Set<string>();
  const visit = (node: ts.Node) => {
    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
      ts.isIdentifier(node.name)
    ) {
      properties.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return ['registeredSourceId', 'registeredMetadata', 'registryVersionHash', 'freshnessDeadlineMs']
    .filter((field) => !properties.has(field))
    .map((field) => `databaseOperations missing property ${field}`);
}

function conditionReferencesSourceAgeMs(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node) => {
    if (ts.isPropertyAccessExpression(child) && child.name.text === 'sourceAgeMs') found = true;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function isNewEntryInsert(node: ts.CallExpression, sourceFile: ts.SourceFile): boolean {
  return (
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'set' &&
    node.expression.expression.getText(sourceFile).endsWith('entries') &&
    node.arguments[1] !== undefined &&
    ts.isIdentifier(node.arguments[1]) &&
    node.arguments[1].text === 'entry'
  );
}

function findObservationCacheGateOffenders(code: string): string[] {
  const sourceFile = parseAst(code, 'feedObservationCache.ts');
  const offenders: string[] = [];
  let guardedInsertCount = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && isNewEntryInsert(node, sourceFile)) {
      let cursor: ts.Node | undefined = node.parent;
      let guarded = false;
      while (cursor && !ts.isSourceFile(cursor)) {
        if (ts.isIfStatement(cursor) && conditionReferencesSourceAgeMs(cursor.expression)) {
          guarded = true;
          break;
        }
        cursor = cursor.parent;
      }
      if (guarded) guardedInsertCount++;
      else offenders.push('entries.set(key, entry) is not guarded by a sourceAgeMs null check');
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  if (guardedInsertCount === 0 && offenders.length === 0) {
    offenders.push('no sourceAgeMs-guarded entries.set(key, entry) found');
  }
  return offenders;
}

function findRetiredStoreOffenders(rel: string, code: string): string[] {
  const sourceFile = parseAst(code, rel);
  const offenders: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const mod = node.moduleSpecifier.text.toLowerCase();
      if (
        mod.includes('snapshothistory') ||
        mod.includes('snapshot_history') ||
        mod.includes('turso') ||
        mod.includes('feedregistryservice')
      ) {
        offenders.push(`${rel} imports retired store ${node.moduleSpecifier.text}`);
      }
    }
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) {
          const mod = arg.text.toLowerCase();
          if (mod.includes('turso') || mod.includes('snapshothistory')) {
            offenders.push(`${rel} requires retired store ${arg.text}`);
          }
        }
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'from') {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg) && arg.text.toLowerCase() === 'oracle_feeds') {
          offenders.push(`${rel} queries retired oracle_feeds table`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return offenders;
}

describe('Feed architecture invariants (AST CI gate)', () => {
  const oracleRuntimeFiles = [...runtimeSourceFiles(ORACLE_ROOT), API_ONCHAIN_ROUTE];

  it('pins native identity in price/onchain-data cache keys even via variables or concatenation', () => {
    const offenders = oracleRuntimeFiles.flatMap((file) =>
      findCacheKeyIdentityOffenders(relPath(file), readFileSync(file, 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('forbids static identity fallback constants across all runtime code (AST, not text includes)', () => {
    const allRuntimeFiles = runtimeSourceFiles(SRC_ROOT, ['.ts', '.tsx']);
    const offenders = allRuntimeFiles.flatMap((file) =>
      findStaticIdentityConstantOffenders(relPath(file), readFileSync(file, 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('requires fail-closed identity proof and unified observation in the shared read layer', () => {
    expect(
      findSharedReadLayerOffenders(
        readFileSync(join(ORACLE_ROOT, 'readPublicFeedPrice.ts'), 'utf8')
      )
    ).toEqual([]);
    expect(
      findDatabaseOperationsOffenders(
        readFileSync(join(ORACLE_ROOT, 'base/databaseOperations.ts'), 'utf8')
      )
    ).toEqual([]);
  });

  it('does not resurrect retired price stores in the live price path', () => {
    const livePaths = [
      'src/lib/oracles/base/databaseOperations.ts',
      'src/lib/oracles/readPublicFeedPrice.ts',
      'src/lib/oracles/utils/dynamicFeedResolver.ts',
    ];
    const offenders = livePaths.flatMap((rel) =>
      findRetiredStoreOffenders(rel, readFileSync(join(REPO_ROOT, rel), 'utf8'))
    );
    expect(offenders).toEqual([]);
  });

  it('rejects unknown-time observations from public cache population in the shared cache', () => {
    expect(
      findObservationCacheGateOffenders(
        readFileSync(join(ORACLE_ROOT, 'feedObservationCache.ts'), 'utf8')
      )
    ).toEqual([]);
  });

  describe('anti-bypass self-tests (synthetic snippets)', () => {
    it('catches multiline templates, string concatenation, forwarded variables and read() keys', () => {
      expect(
        findCacheKeyIdentityOffenders(
          'src/lib/oracles/clients/evil.ts',
          'const k = `price-${symbol}\n-usd`; cache.get(k);'
        )
      ).toHaveLength(1);
      expect(
        findCacheKeyIdentityOffenders(
          'src/lib/oracles/clients/evil.ts',
          "const k = 'p:' + symbol + ':' + chainId; inflightMap.get(k);"
        )
      ).toHaveLength(1);
      expect(
        findCacheKeyIdentityOffenders(
          'src/lib/oracles/clients/evil.ts',
          'const sym = symbol; const key2 = `${sym}:v1`; this.priceCache.set(key2, price);'
        )
      ).toHaveLength(1);
      expect(
        findCacheKeyIdentityOffenders(
          'src/lib/oracles/readPublicFeedPrice.ts',
          'observations.read({ key: JSON.stringify([symbol, chainId]), load });'
        )
      ).toHaveLength(1);
    });

    it('accepts cache keys carrying native identity or non-symbol constants', () => {
      expect(
        findCacheKeyIdentityOffenders(
          'src/lib/oracles/clients/good.ts',
          'const cacheKey = `${symbol}:${chainId}:${feedAddress}`; cache.get(cacheKey);'
        )
      ).toEqual([]);
      expect(
        findCacheKeyIdentityOffenders(
          'src/lib/oracles/clients/good.ts',
          "cache.get('all-supported-symbols');"
        )
      ).toEqual([]);
      expect(
        findCacheKeyIdentityOffenders(
          'src/lib/oracles/clients/good.ts',
          "feedCacheKey({ provider, networkId, nativeFeedId: contractAddress, valueType: 'price' });"
        )
      ).toEqual([]);
    });

    it('catches static constants via namespace access, aliases, and ?? fallbacks, ignoring comments', () => {
      expect(
        findStaticIdentityConstantOffenders(
          'src/lib/oracles/clients/supra.ts',
          "import { SUPRA_PAIR_INDEX_MAP as M } from '../constants/supraConstants'; const x = M[s];"
        )
      ).toHaveLength(1);
      expect(
        findStaticIdentityConstantOffenders(
          'src/lib/oracles/services/x.ts',
          'const c = asset.contractId ?? REFLECTOR_CRYPTO_CONTRACT;'
        )
      ).toHaveLength(1);
      expect(
        findStaticIdentityConstantOffenders(
          'src/lib/oracles/clients/supra.ts',
          '// SUPRA_PAIR_INDEX_MAP is retired here\nconst note = "SUPRA_PAIR_INDEX_MAP";'
        )
      ).toEqual([]);
    });

    it('rejects forged verifyRegisteredPriceIdentity calls in comments or strings only', () => {
      const forged =
        '// verifyRegisteredPriceIdentity(a, b)\nconst s = "annotateUnknownObservation(";';
      expect(findSharedReadLayerOffenders(forged)).toEqual([
        'missing verifyRegisteredPriceIdentity() call',
        'missing annotateUnknownObservation() call',
      ]);
      const bypassedTernary =
        "verifyRegisteredPriceIdentity(a, b); annotateUnknownObservation(v); const r = sourceType === 'unknown' ? value : annotateObservation(value);";
      expect(findSharedReadLayerOffenders(bypassedTernary)).toContain(
        'unknown sourceType branch returns unannotated value'
      );
    });

    it('catches unguarded cache population and retired stores without flagging comments', () => {
      const unguarded =
        'this.entries.set(key, entry); if (result.decision.sourceAgeMs !== null) { console.log(1); }';
      expect(findObservationCacheGateOffenders(unguarded)).toContain(
        'entries.set(key, entry) is not guarded by a sourceAgeMs null check'
      );
      expect(
        findRetiredStoreOffenders(
          'src/lib/oracles/base/databaseOperations.ts',
          "import x from '@/lib/turso/client'; db.from('oracle_feeds');"
        )
      ).toHaveLength(2);
      expect(
        findRetiredStoreOffenders(
          'src/lib/oracles/base/databaseOperations.ts',
          '// oracle_feeds and turso were retired\nconst s = "oracle_feeds";'
        )
      ).toEqual([]);
    });
  });
});
