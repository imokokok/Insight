import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const ORACLE_ROOT = join(process.cwd(), 'src/lib/oracles');
const API_ROOT = join(process.cwd(), 'src/app/api/oracles/on-chain/route.ts');

function runtimeSourceFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      result.push(...runtimeSourceFiles(path));
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      result.push(path);
    }
  }
  return result;
}

const runtimeFiles = [...runtimeSourceFiles(ORACLE_ROOT), API_ROOT];
const readSource = (path: string) => readFileSync(path, 'utf8');

describe('Feed architecture invariants (CI gate)', () => {
  it('pins exact native identity in every runtime price/onchain-data cache key', () => {
    // Aggregate metrics, DIA supply catalogs and feed-discovery evidence
    // correlation maps are not price observations; every price / onchain-data
    // / inflight cache key is in scope.
    const outOfScope = new Set([
      'src/lib/oracles/utils/performanceMetricsCalculator.ts',
      'src/lib/oracles/services/diaNetworkService.ts',
      'src/lib/oracles/services/feedDiscovery/pythForwardOnlyFeedRegistrySource.ts',
    ]);
    const bareKeyPattern =
      /(?:const|let)\s+(?:cacheKey|dedupeKey|inFlightKey)\s*=\s*`[^`]*\$\{(?:symbol|upper(?:Symbol)?)\b[^`]*`|\.(?:set|get|delete)\(\s*`[^`]*\$\{(?:symbol|upper(?:Symbol)?)\b[^`]*`/;
    // Network alone is not identity: a key must pin the provider-native feed,
    // contract, pool, signal or pair identity.
    const identityToken =
      /feedId|address|contract|pairIndex|poolAddress|signalId|assetId|nativeFeedId|feedAddressOverride/;
    const offenders: string[] = [];
    for (const file of runtimeFiles) {
      const rel = relative(process.cwd(), file);
      if (outOfScope.has(rel)) continue;
      const source = readSource(file);
      for (const line of source.split('\n')) {
        if (!bareKeyPattern.test(line)) continue;
        if (!identityToken.test(line)) {
          offenders.push(`${rel}: ${line.trim()}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('forbids static identity fallbacks in registered provider runtime adapters', () => {
    const forbidden = [
      ['src/lib/oracles/clients/supra.ts', 'SUPRA_PAIR_INDEX_MAP'],
      ['src/lib/oracles/services/winklinkRealDataService.ts', 'WINKLINK_PRICE_FEEDS'],
      ['src/lib/oracles/services/reflectorDataService.ts', 'REFLECTOR_DEFAULT_DECIMALS'],
      ['src/lib/oracles/services/reflectorDataService.ts', '?? REFLECTOR_CRYPTO_CONTRACT'],
      ['src/lib/oracles/services/diaPriceService.ts', 'DIA_ASSET_MAPPING'],
      ['src/lib/oracles/services/ftsoDataService.ts', 'FLARE_SYMBOL_TO_FEED_ID'],
    ] as const;
    const offenders = forbidden
      .filter(([path, token]) => readSource(join(process.cwd(), path)).includes(token))
      .map(([path, token]) => `${path} contains ${token}`);
    expect(offenders).toEqual([]);
  });

  it('requires fail-closed identity proof and unified observation in the shared read layer', () => {
    const shared = readSource(join(ORACLE_ROOT, 'readPublicFeedPrice.ts'));
    expect(shared).toContain('verifyRegisteredPriceIdentity(');
    expect(shared).toContain('annotateUnknownObservation(');
    expect(shared).not.toContain("sourceType === 'unknown'\n          ? value");

    const operations = readSource(join(ORACLE_ROOT, 'base/databaseOperations.ts'));
    for (const field of [
      'registeredSourceId:',
      'registeredMetadata:',
      'registryVersionHash,',
      'freshnessDeadlineMs,',
    ]) {
      expect(operations).toContain(field);
    }
  });

  it('does not resurrect retired price stores in the live price path', () => {
    const livePaths = [
      'src/lib/oracles/base/databaseOperations.ts',
      'src/lib/oracles/readPublicFeedPrice.ts',
      'src/lib/oracles/utils/dynamicFeedResolver.ts',
    ];
    const retired = ['snapshotHistory', 'oracle_feeds', 'turso', 'feedRegistryService'];
    const offenders: string[] = [];
    for (const path of livePaths) {
      const source = readSource(join(process.cwd(), path)).toLowerCase();
      for (const token of retired) {
        // Only executable imports / queries are forbidden, not comments that
        // document the retired boundary.
        if (
          source.includes(`from '${token.toLowerCase()}`) ||
          source.includes('from "@/lib/supabase/snapshothistory')
        ) {
          offenders.push(`${path} imports ${token}`);
        }
      }
      if (source.includes('supabase.from(') || source.includes('oracle_feeds')) {
        offenders.push(`${path} queries a retired store`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('rejects unknown-time observations from public cache population in the shared read layer', () => {
    const shared = readSource(join(ORACLE_ROOT, 'feedObservationCache.ts'));
    expect(shared).toContain('result.decision.sourceAgeMs !== null');
    expect(shared).toContain('this.entries.delete(key);');
  });
});
