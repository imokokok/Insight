import { type OracleFeedInsert } from '@/lib/supabase/queries';
import { createServiceRoleClient } from '@/lib/supabase/server';
import { mapWithConcurrency } from '@/lib/utils/concurrency';
import { createLogger, normalizeError } from '@/lib/utils/logger';

import { bandSymbols, getBandSignalId } from '../constants/bandConstants';
import {
  CHAINLINK_CATALOG_SOURCE,
  CHAINLINK_CATALOG_VERSION,
  getAllCatalogFeeds,
} from '../constants/chainlinkCatalogLoader';
import {
  CHAINLINK_SOLANA_CHAIN_ID,
  CHAINLINK_SOLANA_MAINNET_CAIP2,
  CHAINLINK_SOLANA_RDD_SOURCE,
  CHAINLINK_SOLANA_RDD_URL,
  CHAINLINK_SOLANA_STORE_PROGRAM_ID,
} from '../constants/chainlinkSolana';
import { DIA_ASSET_MAPPING, type DIAAssetConfig } from '../constants/diaConstants';
import { FLARE_SYMBOL_TO_FEED_ID } from '../constants/flareConstants';
import {
  PYTH_HYPEREVM_CHAIN_ID,
  PYTH_HYPEREVM_CORE_ADDRESS,
  PYTH_HYPEREVM_SPONSORED_FEEDS,
} from '../constants/pythHyperEvm';
import {
  PYTH_SOLANA_CHAIN_ID,
  PYTH_SOLANA_PRICE_UPDATE_OWNER_PROGRAM_ID,
  PYTH_SOLANA_PUSH_ORACLE_PROGRAM_ID,
  PYTH_SOLANA_SPONSORED_FEEDS,
} from '../constants/pythSolana';
import { REFLECTOR_ASSET_CONTRACT_MAP } from '../constants/reflectorConstants';
import { getAssetClass, redstoneSymbols } from '../constants/supportedSymbols';
import { SUPRA_PAIR_INDEX_MAP } from '../constants/supraConstants';
import { TWAP_POOL_ADDRESSES, TWAP_TOKEN_ADDRESSES } from '../constants/twapConstants';

import {
  CHAINLINK_PRICE_FEEDS,
  getSupportedSymbols,
  type ChainlinkPriceFeed,
} from './chainlinkDataSources';
import { chainlinkSolanaOnChainService } from './chainlinkSolanaOnChainService';
import { feedRegistryService } from './feedRegistryService';
import { pythHyperEvmOnChainService } from './pythHyperEvmOnChainService';
import { pythSolanaOnChainService } from './pythSolanaOnChainService';
import { seedStorkOtherEvmPushedFeeds } from './storkOtherEvmFeedSync';
import { getSupraDataService } from './supraDataService';
import { WINKLINK_PRICE_FEEDS } from './winklinkRealDataService';

const logger = createLogger('FeedSyncService');

interface SyncResult {
  provider: string;
  discovered: number;
  upserted: number;
  deactivated: number;
  errors: number;
}

async function upsertFeeds(feeds: OracleFeedInsert[]): Promise<number> {
  if (feeds.length === 0) return 0;
  const supabase = createServiceRoleClient();
  // Seed/catalog refreshes must not silently revive a row that health checks
  // deliberately deactivated. New rows use the database default (active),
  // while conflicts update metadata/address without touching is_active.
  const rows = feeds.map(({ is_active: _isActive, ...feed }) => feed);
  const { data, error } = await supabase
    .from('oracle_feeds')
    .upsert(rows, { onConflict: 'provider,symbol,chain_id' })
    .select();
  if (error) {
    logger.error('Failed to upsert feeds', normalizeError(error));
    return 0;
  }
  return data?.length || 0;
}

type FeedWriter = (feeds: OracleFeedInsert[]) => Promise<number>;

/**
 * Retire only feeds that disappeared from a reviewed, committed catalog.
 *
 * This deliberately compares against the complete catalog rather than the
 * subset that happened to pass this run's on-chain availability probe: a
 * temporary RPC outage or stale feed must not erase coverage. Conversely, a
 * catalog removal is an explicit reviewed change and must stop routing reads
 * to the retired identifier. The source predicate keeps operator-managed rows
 * and feeds from other seed paths out of scope.
 */
async function deactivateRetiredCuratedFeeds(args: {
  provider: 'chainlink' | 'pyth' | 'stork' | 'redstone' | 'supra';
  source:
    | 'chainlink-solana-rdd'
    | 'pyth-solana-sponsored-registry'
    | 'pyth-hyperevm-sponsored-registry';

  chainId: number;
  catalogSymbols: readonly string[];
}): Promise<number> {
  const supabase = createServiceRoleClient();
  const { data, error } = await supabase
    .from('oracle_feeds')
    .select('symbol')
    .eq('provider', args.provider)
    .eq('chain_id', args.chainId)
    .eq('source', args.source)
    .eq('is_active', true);
  if (error) {
    logger.error('Failed to load curated feeds for reconciliation', normalizeError(error), {
      provider: args.provider,
    });
    return 0;
  }

  const catalogSymbols = new Set(args.catalogSymbols);
  const retiredSymbols = (data ?? [])
    .map((row) => row.symbol)
    .filter(
      (symbol): symbol is string => typeof symbol === 'string' && !catalogSymbols.has(symbol)
    );
  if (retiredSymbols.length === 0) return 0;

  const now = new Date().toISOString();
  const results = await mapWithConcurrency(retiredSymbols, 4, async (symbol) => {
    const { error: updateError } = await supabase
      .from('oracle_feeds')
      .update({
        is_active: false,
        updated_at: now,
        deactivated_reason: 'curated_registry_retired',
        deactivated_at: now,
      })
      .eq('provider', args.provider)
      .eq('symbol', symbol)
      .eq('chain_id', args.chainId)
      .eq('source', args.source)
      .eq('is_active', true);
    if (updateError) {
      logger.error('Failed to retire removed curated feed', normalizeError(updateError), {
        provider: args.provider,
        symbol,
      });
      return false;
    }
    return true;
  });
  return results.filter(Boolean).length;
}

/**
 * Provider order used by `fullSync` when no single provider is requested.
 * `chainlink` is listed first for documentation value; the no-argument path
 * seeds it explicitly (catalog, then registry) before the remaining providers.
 */
const SEED_PROVIDER_ORDER = [
  'chainlink',
  'pyth',
  'stork',
  'supra',
  'dia',
  'redstone',
  'api3',
  'winklink',
  'twap',
  'twap-token',
  'reflector',
  'flare',
  'band',
] as const;

class FeedSyncService {
  private readonly writeFeeds: FeedWriter;
  private readonly reconcileRetiredFeeds: boolean;

  constructor(options: { writeFeeds?: FeedWriter; reconcileRetiredFeeds?: boolean } = {}) {
    this.writeFeeds = options.writeFeeds ?? upsertFeeds;
    this.reconcileRetiredFeeds = options.reconcileRetiredFeeds ?? true;
  }

  // ─── Chainlink ────────────────────────────────────────────────────

  async seedChainlinkFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'chainlink',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    for (const [symbol, chainMap] of Object.entries(CHAINLINK_PRICE_FEEDS)) {
      for (const [chainIdStr, feed] of Object.entries(
        chainMap as Record<string, ChainlinkPriceFeed>
      )) {
        feeds.push({
          provider: 'chainlink',
          symbol,
          chain_id: Number(chainIdStr),
          address: feed.address,
          name: feed.name,
          decimals: feed.decimals,
          category: feed.category,
          is_active: true,
          source: 'hardcoded',
        });
        result.discovered++;
      }
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  /**
   * Seed Chainlink feeds from the committed catalog directory (the official
   * universe). This is now the PRIMARY seed path — it covers every network ×
   * base pair we know about and does not require the on-chain Feed Registry to be
   * reachable. Falls back to the curated hardcoded map only if the directory is
   * somehow empty (defensive; should never happen).
   */
  async syncChainlinkFeedsFromCatalog(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'chainlink',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };

    const catalogFeeds = getAllCatalogFeeds();
    if (catalogFeeds.length === 0) {
      // Defensive: if the directory is empty, fall back so we still seed the
      // 95 hand-verified feeds instead of writing zero rows.
      logger.warn('Chainlink catalog directory is empty; falling back to hardcoded map');
      return this.seedChainlinkFeedsFromHardcoded();
    }

    const feeds: OracleFeedInsert[] = catalogFeeds.map(({ symbol, chainId, entry }) => ({
      provider: 'chainlink',
      symbol,
      chain_id: chainId,
      address: entry.proxyAddress,
      name: `${entry.base} / ${entry.quote}`,
      decimals: entry.decimals,
      category: entry.category,
      is_active: true,
      source: 'catalog',
    }));
    result.discovered = feeds.length;

    logger.info(
      `Seeding Chainlink from catalog directory v${CHAINLINK_CATALOG_VERSION} (${CHAINLINK_CATALOG_SOURCE}) — ${feeds.length} feeds`
    );

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  async syncChainlinkFeedsFromRegistry(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'chainlink',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    try {
      const symbols = getSupportedSymbols();
      const discovered = await feedRegistryService.discoverFeedsOnEthereum(symbols);
      result.discovered = discovered.length;
      if (discovered.length === 0) return result;

      const feeds: OracleFeedInsert[] = discovered.map((f) => ({
        provider: 'chainlink',
        symbol: f.symbol,
        chain_id: f.chainId,
        address: f.address,
        name: f.description,
        decimals: f.decimals,
        category: f.category,
        is_active: true,
        source: 'feed-registry',
      }));

      result.upserted = await this.writeFeeds(feeds);
    } catch (error) {
      logger.error('Failed to sync chainlink feeds from registry', normalizeError(error));
      result.errors++;
    }
    return result;
  }

  /**
   * Seed native Chainlink Solana feeds from the official live Reference Data
   * Directory, but activate an entry only after a direct mainnet account read
   * proves the OCR2 owner, layout, pair, positive answer and heartbeat-based
   * freshness. The directory supplies discovery metadata, never a price.
   */
  async syncChainlinkSolanaFeeds(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'chainlink',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    let officialSymbols: string[] | null = null;

    try {
      const officialFeeds = await chainlinkSolanaOnChainService.getOfficialFeeds();
      officialSymbols = officialFeeds.map((feed) => feed.alias);
      result.discovered = officialFeeds.length;

      const readings = await chainlinkSolanaOnChainService.getPrices(officialFeeds);
      const readingsByAddress = new Map(
        readings.map((reading) => [reading.accountAddress, reading])
      );
      const usableFeeds = officialFeeds.flatMap((feed) => {
        const reading = readingsByAddress.get(feed.accountAddress);
        return reading ? [{ feed, reading }] : [];
      });
      result.errors = result.discovered - usableFeeds.length;

      const feeds: OracleFeedInsert[] = usableFeeds.map(({ feed, reading }) => ({
        provider: 'chainlink',
        symbol: feed.alias,
        chain_id: CHAINLINK_SOLANA_CHAIN_ID,
        address: reading.accountAddress,
        name: `Chainlink Solana ${reading.description}`,
        decimals: reading.decimals,
        category: this.inferCategory(feed.alias.split('/')[0]),
        is_active: true,
        source: CHAINLINK_SOLANA_RDD_SOURCE,
        metadata: {
          solanaNetwork: CHAINLINK_SOLANA_MAINNET_CAIP2,
          referenceDataDirectory: CHAINLINK_SOLANA_RDD_URL,
          accountOwner: CHAINLINK_SOLANA_STORE_PROGRAM_ID,
          accountDescription: reading.description,
          roundId: reading.roundId,
          rawAnswer: reading.answer,
          transmissionSlot: reading.transmissionSlot,
          observationSlot: reading.observationSlot,
          accountDataHash: reading.accountDataHash,
          heartbeatSeconds: reading.heartbeatSeconds,
          freshnessPolicy:
            'OCR2 owner + Transmissions v2 layout + pair + positive answer + timestamp <= 2 * official heartbeat',
        },
      }));
      result.upserted = await this.writeFeeds(feeds);
    } catch (error) {
      logger.error('Failed to sync native Chainlink Solana feeds', normalizeError(error));
      result.errors = Math.max(1, result.discovered);
    }

    // Reconcile only after fetching and parsing the complete official directory.
    // A transient RDD/RPC failure must not retire healthy evidence rows.
    if (officialSymbols && this.reconcileRetiredFeeds) {
      result.deactivated = await deactivateRetiredCuratedFeeds({
        provider: 'chainlink',
        source: CHAINLINK_SOLANA_RDD_SOURCE,
        chainId: CHAINLINK_SOLANA_CHAIN_ID,
        catalogSymbols: officialSymbols,
      });
    }
    return result;
  }

  async seedChainlinkFeeds(): Promise<SyncResult> {
    const catalog = await this.syncChainlinkFeedsFromCatalog();
    const solana = await this.syncChainlinkSolanaFeeds();
    return {
      provider: 'chainlink',
      discovered: catalog.discovered + solana.discovered,
      upserted: catalog.upserted + solana.upserted,
      deactivated: catalog.deactivated + solana.deactivated,
      errors: catalog.errors + solana.errors,
    };
  }

  async verifyChainlinkFeeds(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'chainlink',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    try {
      const supabase = createServiceRoleClient();
      const { data: feeds, error } = await supabase
        .from('oracle_feeds')
        .select('*')
        .eq('provider', 'chainlink')
        .eq('is_active', true);
      if (error || !feeds) {
        result.errors++;
        return result;
      }

      const sample = feeds.sort(() => Math.random() - 0.5).slice(0, 20);
      for (const feed of sample) {
        const verified = await feedRegistryService.verifyFeedOnChain(
          feed.symbol,
          feed.chain_id,
          feed.address as `0x${string}`
        );
        if (!verified) {
          logger.warn(`Feed may be inactive: ${feed.symbol} on chain ${feed.chain_id}`);
        }
      }
      result.discovered = sample.length;
    } catch (error) {
      logger.error('Failed to verify feeds', normalizeError(error));
      result.errors++;
    }
    return result;
  }

  // ─── Pyth Core ───────────────────────────────────────────────────

  /**
   * Seed all Pyth-sponsored Solana shard-0 feeds after directly validating
   * their currently posted Pyth Core account. The batch read is evidence-first:
   * a catalogue entry becomes active only when its PDA, owner, full guardian
   * verification, feed ID, publish time and confidence interval all pass.
   */
  async seedPythSolanaSponsoredFeeds(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'pyth',
      discovered: PYTH_SOLANA_SPONSORED_FEEDS.length,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };

    try {
      const readings = await pythSolanaOnChainService.getPrices(PYTH_SOLANA_SPONSORED_FEEDS);
      const readingsByFeedId = new Map(
        readings.map((reading) => [reading.feedId.slice(2), reading])
      );
      const usableFeeds = PYTH_SOLANA_SPONSORED_FEEDS.flatMap((feed) => {
        const reading = readingsByFeedId.get(feed.id);
        return reading ? [{ feed, reading }] : [];
      });
      result.errors = result.discovered - usableFeeds.length;

      const feeds: OracleFeedInsert[] = usableFeeds.map(({ feed, reading }) => ({
        provider: 'pyth',
        symbol: feed.alias,
        // Insight represents Solana mainnet with chain_id 0. `source` and
        // `solanaNetwork` retain the required chain specificity for consumers
        // that also store off-chain / chain-agnostic provider rows under 0.
        chain_id: PYTH_SOLANA_CHAIN_ID,
        address: reading.accountAddress,
        name: `Pyth Solana ${feed.alias}`,
        decimals: Math.max(0, -reading.exponent),
        category: this.inferCategory(feed.alias.split('/')[0]),
        is_active: true,
        source: 'pyth-solana-sponsored-registry',
        metadata: {
          feedId: reading.feedId,
          accountAddress: reading.accountAddress,
          pdaDerivationProgram: PYTH_SOLANA_PUSH_ORACLE_PROGRAM_ID,
          accountOwner: PYTH_SOLANA_PRICE_UPDATE_OWNER_PROGRAM_ID,
          solanaNetwork: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
          shardId: 0,
          postedSlot: reading.postedSlot,
          observationSlot: reading.observationSlot,
          accountDataHash: reading.accountDataHash,
          timeDifferenceSeconds: feed.timeDifferenceSeconds,
          priceDeviationPercent: feed.priceDeviationPercent,
          quoteType: feed.alias.endsWith('.RR') ? 'reference-rate' : 'price',
          freshnessPolicy:
            'PDA derivation + Pyth Receiver owner + full verification + feed ID + publish_time <= 2 * sponsored_time_difference',
        },
      }));
      result.upserted = await this.writeFeeds(feeds);
    } catch (error) {
      logger.error('Failed to batch-read Pyth Solana sponsored feeds', normalizeError(error));
      result.errors = result.discovered;
    }

    if (this.reconcileRetiredFeeds) {
      result.deactivated = await deactivateRetiredCuratedFeeds({
        provider: 'pyth',
        source: 'pyth-solana-sponsored-registry',
        chainId: PYTH_SOLANA_CHAIN_ID,
        catalogSymbols: PYTH_SOLANA_SPONSORED_FEEDS.map((feed) => feed.alias),
      });
    }
    return result;
  }

  /** Resolve the three official HyperEVM feed IDs from Pyth metadata, then read Pyth Core directly. */
  async seedPythHyperEvmSponsoredFeeds(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'pyth',
      discovered: PYTH_HYPEREVM_SPONSORED_FEEDS.length,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const readings = await pythHyperEvmOnChainService.getPrices(PYTH_HYPEREVM_SPONSORED_FEEDS);
    const readingsByAlias = new Map(readings.map((reading) => [reading.alias, reading]));
    const usableFeeds = PYTH_HYPEREVM_SPONSORED_FEEDS.flatMap((feed) => {
      const reading = readingsByAlias.get(feed.alias);
      return reading ? [{ feed, reading }] : [];
    });
    result.errors = result.discovered - usableFeeds.length;
    result.upserted = await this.writeFeeds(
      usableFeeds.map(({ feed, reading }) => ({
        provider: 'pyth',
        symbol: feed.alias,
        chain_id: PYTH_HYPEREVM_CHAIN_ID,
        address: PYTH_HYPEREVM_CORE_ADDRESS,
        name: `Pyth HyperEVM ${feed.alias}`,
        decimals: Math.max(0, -reading.exponent),
        category: this.inferCategory(feed.alias.split('/')[0]),
        is_active: true,
        source: 'pyth-hyperevm-sponsored-registry',
        metadata: {
          feedId: reading.feedId,
          pythContract: PYTH_HYPEREVM_CORE_ADDRESS,
          chainId: PYTH_HYPEREVM_CHAIN_ID,
          timeDifferenceSeconds: feed.timeDifferenceSeconds,
          priceDeviationPercent: feed.priceDeviationPercent,
          quoteType: feed.quoteType,
          freshnessPolicy: 'publish_time <= 2 * sponsored_time_difference',
          directorySource: 'https://docs.pyth.network/pro/sponsored-feeds',
          feedIdSource: 'https://docs.pyth.network/api-reference/hermes/price-feeds',
          quorumStatus: 'shadow-only-pending-freshness-and-source-review',
        },
      }))
    );
    if (readings.length > 0 && this.reconcileRetiredFeeds) {
      result.deactivated = await deactivateRetiredCuratedFeeds({
        provider: 'pyth',
        source: 'pyth-hyperevm-sponsored-registry',
        chainId: PYTH_HYPEREVM_CHAIN_ID,
        catalogSymbols: PYTH_HYPEREVM_SPONSORED_FEEDS.map((feed) => feed.alias),
      });
    }
    return result;
  }

  /** Seed the reviewed Solana and HyperEVM Pyth directories. */
  async seedPythSponsoredFeeds(): Promise<SyncResult> {
    const [solana, hyperevm] = await Promise.all([
      this.seedPythSolanaSponsoredFeeds(),
      this.seedPythHyperEvmSponsoredFeeds(),
    ]);
    return {
      provider: 'pyth',
      discovered: solana.discovered + hyperevm.discovered,
      upserted: solana.upserted + hyperevm.upserted,
      deactivated: solana.deactivated + hyperevm.deactivated,
      errors: solana.errors + hyperevm.errors,
    };
  }

  // ─── Supra ────────────────────────────────────────────────────────

  async seedSupraFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'supra',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    for (const [symbol, pairIndex] of Object.entries(SUPRA_PAIR_INDEX_MAP)) {
      feeds.push({
        provider: 'supra',
        symbol,
        chain_id: 0,
        address: String(pairIndex),
        name: `${symbol}/USD`,
        decimals: 8,
        category: this.inferCategory(symbol),
        is_active: true,
        source: 'hardcoded',
        metadata: { pairIndex },
      });
      result.discovered++;
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  async seedSupraFeeds(): Promise<SyncResult> {
    return this.seedSupraFeedsFromHardcoded();
  }

  // ─── DIA ──────────────────────────────────────────────────────────

  async seedDIAFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'dia',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    for (const [symbol, config] of Object.entries(DIA_ASSET_MAPPING) as [
      string,
      DIAAssetConfig,
    ][]) {
      feeds.push({
        provider: 'dia',
        symbol,
        chain_id: 0,
        address: config.address,
        name: `${symbol}/USD`,
        decimals: config.decimals || 8,
        category: this.inferCategory(symbol),
        is_active: true,
        source: 'hardcoded',
        metadata: { blockchain: config.blockchain },
      });
      result.discovered++;
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  // ─── RedStone ─────────────────────────────────────────────────────

  async seedRedStoneFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'redstone',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    for (const symbol of redstoneSymbols) {
      feeds.push({
        provider: 'redstone',
        symbol,
        chain_id: 0,
        address: symbol,
        name: `${symbol}/USD`,
        decimals: 8,
        category: this.inferCategory(symbol),
        is_active: true,
        source: 'hardcoded',
      });
      result.discovered++;
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  // ─── API3 ─────────────────────────────────────────────────────────

  async seedAPI3FeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'api3',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    // API3 dAPI name mapping (mirrored from api3NetworkService)
    const SYMBOL_TO_DAPI: Record<string, string> = {
      ETH: 'ETH/USD',
      BTC: 'BTC/USD',
      BNB: 'BNB/USD',
      SOL: 'SOL/USD',
      ARB: 'ARB/USD',
      COMP: 'COMP/USD',
      BAL: 'BAL/USD',
      USDC: 'USDC/USD',
      USDT: 'USDT/USD',
      DAI: 'DAI/USD',
      WBTC: 'WBTC/USD',
      AVAX: 'AVAX/USD',
      LINK: 'LINK/USD',
      MATIC: 'MATIC/USD',
      OP: 'OP/USD',
      UNI: 'UNI/USD',
      AAVE: 'AAVE/USD',
      DOGE: 'DOGE/USD',
      XRP: 'XRP/USD',
      ADA: 'ADA/USD',
      DOT: 'DOT/USD',
      LTC: 'LTC/USD',
      BCH: 'BCH/USD',
      ETC: 'ETC/USD',
      XLM: 'XLM/USD',
      ATOM: 'ATOM/USD',
      SHIB: 'SHIB/USD',
      FTM: 'FTM/USD',
      GRT: 'GRT/USD',
      SUSHI: 'SUSHI/USD',
      MKR: 'MKR/USD',
      YFI: 'YFI/USD',
      CRV: 'CRV/USD',
      SNX: 'SNX/USD',
      THETA: 'THETA/USD',
      KAVA: 'KAVA/USD',
      PEPE: 'PEPE/USD',
      BONK: 'BONK/USD',
      WIF: 'WIF/USD',
      INJ: 'INJ/USD',
      SUI: 'SUI/USD',
      SEI: 'SEI/USD',
      TIA: 'TIA/USD',
      TON: 'TON/USD',
      FRAX: 'FRAX/USD',
      LUSD: 'LUSD/USD',
      WETH: 'WETH/USD',
    };

    // API3 supported chain IDs
    const API3_CHAIN_IDS = [1, 42161, 137, 43114, 56, 8453, 10, 250];

    for (const [symbol, dapiName] of Object.entries(SYMBOL_TO_DAPI)) {
      for (const chainId of API3_CHAIN_IDS) {
        feeds.push({
          provider: 'api3',
          symbol,
          chain_id: chainId,
          address: dapiName,
          name: dapiName,
          decimals: 8,
          category: this.inferCategory(symbol),
          is_active: true,
          source: 'hardcoded',
          metadata: { dapiName },
        });
        result.discovered++;
      }
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  // ─── WINkLink ─────────────────────────────────────────────────────

  async seedWinklinkFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'winklink',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    for (const [pair, address] of Object.entries(WINKLINK_PRICE_FEEDS)) {
      const symbol = pair.replace('-USD', '');
      feeds.push({
        provider: 'winklink',
        symbol,
        chain_id: 0,
        address,
        name: pair,
        decimals: 8,
        category: this.inferCategory(symbol),
        is_active: true,
        source: 'hardcoded',
      });
      result.discovered++;
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  // ─── TWAP ─────────────────────────────────────────────────────────

  async seedTwapFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'twap',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    for (const [symbol, chainMap] of Object.entries(TWAP_POOL_ADDRESSES)) {
      for (const [chainIdStr, pool] of Object.entries(chainMap)) {
        if (!pool.address) continue;
        feeds.push({
          provider: 'twap',
          symbol,
          chain_id: Number(chainIdStr),
          address: pool.address,
          name: `${pool.token0}/${pool.token1}`,
          decimals: 18,
          category: this.inferCategory(symbol),
          is_active: true,
          source: 'hardcoded',
          metadata: { feeTier: pool.feeTier, token0: pool.token0, token1: pool.token1 },
        });
        result.discovered++;
      }
    }

    // Also seed token addresses as separate entries
    for (const [tokenSymbol, chainMap] of Object.entries(TWAP_TOKEN_ADDRESSES)) {
      for (const [chainIdStr, address] of Object.entries(chainMap)) {
        feeds.push({
          provider: 'twap-token',
          symbol: tokenSymbol,
          chain_id: Number(chainIdStr),
          address,
          name: tokenSymbol,
          decimals: 18,
          category: this.inferCategory(tokenSymbol),
          is_active: true,
          source: 'hardcoded',
        });
        result.discovered++;
      }
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  // ─── Reflector ────────────────────────────────────────────────────

  async seedReflectorFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'reflector',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    for (const [symbol, contractId] of Object.entries(REFLECTOR_ASSET_CONTRACT_MAP)) {
      const category = this.inferCategory(symbol);
      feeds.push({
        provider: 'reflector',
        symbol,
        chain_id: 0,
        address: contractId,
        name: `${symbol}/USD`,
        decimals: 14,
        category,
        is_active: true,
        source: 'hardcoded',
        metadata: { contractType: category === 'forex' ? 'forex' : 'crypto' },
      });
      result.discovered++;
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  // ─── Flare ────────────────────────────────────────────────────────

  async seedFlareFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'flare',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];

    const FLARE_NETWORK_CHAIN_ID: Record<string, number> = {
      flare: 14,
      songbird: 19,
      coston2: 114,
    };

    for (const [symbol, feedId] of Object.entries(FLARE_SYMBOL_TO_FEED_ID)) {
      // Seed for Flare mainnet by default
      const chainId = FLARE_NETWORK_CHAIN_ID.flare;
      const category = this.inferCategory(symbol);
      feeds.push({
        provider: 'flare',
        symbol,
        chain_id: chainId,
        address: feedId,
        name: `${symbol}/USD`,
        decimals: 8,
        category,
        is_active: true,
        source: 'hardcoded',
        metadata: { feedId, network: 'flare' },
      });
      result.discovered++;
    }

    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  async seedBandFeedsFromHardcoded(): Promise<SyncResult> {
    const result: SyncResult = {
      provider: 'band',
      discovered: 0,
      upserted: 0,
      deactivated: 0,
      errors: 0,
    };
    const feeds: OracleFeedInsert[] = [];
    for (const symbol of bandSymbols) {
      const signalId = getBandSignalId(symbol);
      if (!signalId) continue;
      feeds.push({
        provider: 'band',
        symbol: `${symbol}/USD`,
        chain_id: 0,
        address: signalId,
        name: `${symbol} / USD`,
        decimals: 9,
        category: this.inferCategory(symbol),
        is_active: true,
        source: 'bandchain-v3-static-fallback',
        metadata: { signalId },
      });
      result.discovered++;
    }
    result.upserted = await this.writeFeeds(feeds);
    return result;
  }

  // ─── Full Sync ────────────────────────────────────────────────────

  async fullSync(provider?: string): Promise<SyncResult[]> {
    const results: SyncResult[] = [];

    if (provider) {
      results.push(await this.runSeeder(provider));
    } else {
      // Primary: seed the committed catalog directory (official universe, no RPC).
      // Then run the on-chain Feed Registry as a best-effort mainnet freshness
      // supplement (it updates proxy addresses / discovers any mainnet feeds the
      // directory lacks). Other providers follow.
      results.push(await this.syncChainlinkFeedsFromCatalog());
      results.push(await this.syncChainlinkFeedsFromRegistry());
      results.push(await this.syncChainlinkSolanaFeeds());
      // Seed other providers
      for (const name of SEED_PROVIDER_ORDER) {
        if (name !== 'chainlink') {
          results.push(await this.runSeeder(name));
        }
      }
    }

    return results;
  }

  /**
   * Dispatch one named seeder.
   *
   * `provider` can originate from a request, so it is matched by an exhaustive
   * `switch` instead of being used as a key that selects a callable. An explicit
   * switch keeps the reachable set of seeder implementations statically visible
   * (CodeQL js/unvalidated-dynamic-method-call) and makes an unknown provider a
   * checked error rather than an `undefined` lookup.
   */
  private async runSeeder(provider: string): Promise<SyncResult> {
    switch (provider) {
      case 'chainlink':
        return this.seedChainlinkFeeds();
      case 'pyth':
        return this.seedPythSponsoredFeeds();
      case 'stork':
        return seedStorkOtherEvmPushedFeeds({
          writeFeeds: this.writeFeeds,
          reconcileRetired: this.reconcileRetiredFeeds,
        });
      case 'supra':
        return this.seedSupraFeeds();
      case 'dia':
        return this.seedDIAFeedsFromHardcoded();
      case 'redstone':
        return this.seedRedStoneFeedsFromHardcoded();
      case 'api3':
        return this.seedAPI3FeedsFromHardcoded();
      case 'winklink':
        return this.seedWinklinkFeedsFromHardcoded();
      case 'twap':
      case 'twap-token':
        return this.seedTwapFeedsFromHardcoded();
      case 'reflector':
        return this.seedReflectorFeedsFromHardcoded();
      case 'flare':
        return this.seedFlareFeedsFromHardcoded();
      case 'band':
        return this.seedBandFeedsFromHardcoded();
      default:
        throw new Error(`Unsupported feed sync provider: ${provider}`);
    }
  }

  // ─── Helpers ──────────────────────────────────────────────────────

  private inferCategory(symbol: string): string {
    return getAssetClass(symbol);
  }
}

export const feedSyncService = new FeedSyncService();

export type SeedFeedProvider = 'pyth' | 'stork' | 'supra' | 'twap' | 'twap-token';

export interface BandPageEvidence {
  requestedKey: string | null;
  reportedTotal: number;
  rowCount: number;
  nextKey: string | null;
}

export interface BandSourceEvidence {
  kind: 'band-v3-pagination';
  /** CurrentFeeds is one unpaginated response containing the complete active-feed list. */
  currentFeedsCount: number;
  allPricesPages: BandPageEvidence[];
}

export type FeedSourceCompleteness =
  | {
      status: 'verified';
      candidateCount: number;
      acceptedCount: number;
      rejectedCount: number;
      rejectionReasons: string[];
      evidence: BandSourceEvidence;
    }
  | {
      status: 'unverified';
      candidateCount: number;
      acceptedCount: number;
      rejectedCount: number;
      rejectionReasons: string[];
      reason: string;
    };

export interface ProviderSeedCollection {
  /** Whether every captured seed row passed provider-specific validation. */
  complete: boolean;
  provider: SeedFeedProvider;
  discovered: number;
  /** Validated rows remain available even when the capture is partial. */
  feeds: OracleFeedInsert[];
  errors: string[];
  /** Upstream-wide completeness is a separate assertion from capture validity. */
  sourceCompleteness: FeedSourceCompleteness;
}

export type UnverifiedSeedSourceCompleteness = Extract<
  FeedSourceCompleteness,
  { status: 'unverified' }
>;

function unverifiedSeedSourceCompleteness(
  provider: SeedFeedProvider,
  candidateCount: number,
  acceptedCount: number,
  rejectionReasons: string[]
): UnverifiedSeedSourceCompleteness {
  const accountedCandidates = Math.max(candidateCount, acceptedCount);
  return {
    status: 'unverified',
    candidateCount: accountedCandidates,
    acceptedCount,
    rejectedCount: accountedCandidates - acceptedCount,
    rejectionReasons,
    reason: `${provider} uses a reviewed seed snapshot without documented upstream total or full-pagination evidence`,
  };
}

/**
 * Capture one reviewed seed provider without touching Supabase. `complete`
 * reports whether this capture's rows passed provider-specific validation;
 * `sourceCompleteness` separately reports whether the upstream catalogue is
 * proven complete. The legacy all-provider collector still requires both.
 * `twap` intentionally also captures `twap-token` rows, as the production
 * seeder has always published both through one call.
 */
export async function collectProviderSeedFeeds(
  provider: SeedFeedProvider
): Promise<ProviderSeedCollection> {
  if (provider === 'supra') {
    return collectSupraLiveFeedCollection();
  }

  const feeds: OracleFeedInsert[] = [];
  const errors: string[] = [];
  const collector = new FeedSyncService({
    writeFeeds: async (batch) => {
      feeds.push(...batch);
      return batch.length;
    },
    reconcileRetiredFeeds: false,
  });

  let results: SyncResult[] = [];
  try {
    results = await collector.fullSync(provider);
  } catch (error) {
    errors.push(
      `${provider} seed collection failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const discovered = results.reduce((sum, result) => sum + result.discovered, 0);
  const validationErrors: string[] = [];
  for (const result of results) {
    if (result.errors > 0) {
      validationErrors.push(
        `${result.provider} seed validation rejected ${result.errors} candidate(s)`
      );
    }
    if (result.discovered !== result.upserted) {
      validationErrors.push(
        `${result.provider} seed source was incomplete (${result.upserted}/${result.discovered} collected)`
      );
    }
  }
  if (results.length === 0 || discovered === 0 || feeds.length !== discovered) {
    validationErrors.push(`${provider} seed source returned no complete feed collection`);
  }

  const sourceCompleteness = unverifiedSeedSourceCompleteness(
    provider,
    discovered,
    feeds.length,
    validationErrors
  );
  errors.push(...validationErrors);
  const complete =
    errors.length === 0 && results.length > 0 && discovered > 0 && feeds.length === discovered;
  return { complete, provider, discovered, feeds, errors, sourceCompleteness };
}

/**
 * The legacy Supra writer remains a reviewed hardcoded metadata seed. This
 * collector checks one fresh DORA observation per reviewed index, but that
 * curated index map is not proof of the upstream catalogue total.
 */
async function collectSupraLiveFeedCollection(): Promise<ProviderSeedCollection> {
  const entries = Object.entries(SUPRA_PAIR_INDEX_MAP);
  const expectedByIndex = new Map(entries.map(([symbol, pairIndex]) => [pairIndex, symbol]));
  const chunks: number[][] = [];
  for (let index = 0; index < entries.length; index += 25) {
    chunks.push(entries.slice(index, index + 25).map(([, pairIndex]) => pairIndex));
  }

  let prices: Awaited<ReturnType<ReturnType<typeof getSupraDataService>['fetchLatestPrices']>>;
  try {
    const batches = await mapWithConcurrency(chunks, 2, (pairIndexes) =>
      getSupraDataService().fetchLatestPrices(pairIndexes)
    );
    prices = batches.flat();
  } catch (error) {
    const failure = `Supra live collection failed: ${error instanceof Error ? error.message : String(error)}`;
    const sourceCompleteness = unverifiedSeedSourceCompleteness('supra', entries.length, 0, [
      failure,
    ]);
    return {
      complete: false,
      provider: 'supra',
      discovered: entries.length,
      feeds: [],
      errors: [failure, sourceCompleteness.reason],
      sourceCompleteness,
    };
  }

  const pricesByIndex = new Map<number, (typeof prices)[number]>();
  for (const price of prices) {
    if (!expectedByIndex.has(price.pairIndex) || pricesByIndex.has(price.pairIndex)) {
      const failure = 'Supra live collection returned an unexpected or duplicate pair index';
      const sourceCompleteness = unverifiedSeedSourceCompleteness(
        'supra',
        entries.length,
        pricesByIndex.size,
        [failure]
      );
      return {
        complete: false,
        provider: 'supra',
        discovered: entries.length,
        feeds: [],
        errors: [failure, sourceCompleteness.reason],
        sourceCompleteness,
      };
    }
    pricesByIndex.set(price.pairIndex, price);
  }

  const { isFreshTimestamp } = await import('@/app/api/cron/sync-feeds/feedProbeRegistry');
  const feeds: OracleFeedInsert[] = [];
  const errors: string[] = [];
  for (const [symbol, pairIndex] of entries) {
    const price = pricesByIndex.get(pairIndex);
    if (!price) {
      errors.push(`Supra live collection omitted pair index ${pairIndex} (${symbol})`);
      continue;
    }
    const category = getAssetClass(symbol);
    if (
      typeof price.price !== 'number' ||
      !Number.isFinite(price.price) ||
      price.price <= 0 ||
      !isFreshTimestamp({ provider: 'supra', category } as OracleFeedInsert, price.timestamp)
    ) {
      errors.push(`Supra live collection returned an invalid or stale value for ${symbol}`);
      continue;
    }
    feeds.push({
      provider: 'supra',
      symbol,
      chain_id: 0,
      address: String(pairIndex),
      name: `${symbol}/USD`,
      decimals: 8,
      category,
      is_active: true,
      source: 'supra-dora-live',
      metadata: {
        pairIndex,
        preverified: true,
        discoveredValue: price.price,
        discoveredTimestamp: price.timestamp,
      },
    });
  }

  const sourceCompleteness = unverifiedSeedSourceCompleteness(
    'supra',
    entries.length,
    feeds.length,
    errors
  );
  const complete = errors.length === 0 && feeds.length === entries.length;
  return {
    complete,
    provider: 'supra',
    discovered: entries.length,
    feeds,
    errors,
    sourceCompleteness,
  };
}
