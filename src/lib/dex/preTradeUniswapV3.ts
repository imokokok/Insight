import { baseUniswapV3WethUsdcProfile, baseUniswapV3WethUsdc500Profile } from './baseUniswapV3';
import { hyperSwapV3WhypeUsdcProfile } from './hyperswapV3';
import { bnbPancakeSwapV3UsdtBtcbProfile, reviewedPancakeSwapV3Profile } from './pancakeSwapV3';
import {
  exactV3StyleAmountInRaw,
  normalizedV3Symbol,
  reviewedV3InputDecimals,
  reviewedV3StyleQuote,
} from './preTradeV3Shared';
import {
  getUniswapV3MarketSnapshot,
  reviewedUniswapV3PublicProfile,
  type ReviewedUniswapV3PublicProfileId,
  type UniswapV3MarketProfile,
  type UniswapV3MarketSnapshot,
  type UniswapV3CompatibleVenue,
  type UniswapV3QuoteDirection,
} from './uniswapV3Market';

export type ReviewedUniswapV3PreTradeProfile =
  | 'base-weth-usdc'
  | 'base-uniswap-v3-weth-usdc-500'
  | 'base-pancakeswap-v3-usdc-usdt'
  | 'bnb-pancakeswap-v3-usdt-usdc'
  | 'bnb-pancakeswap-v3-usdt-wbnb'
  | 'hyperevm-hyperswap-v3-whype-usdc-500';

/**
 * Explicit pool selection for the Base WETH→USDC route, which now has two
 * reviewed profiles. Without it the legacy 0.3% pool is admitted so existing
 * callers keep their binding semantics; the deeper 0.05% pool must be named.
 */
export type ReviewedBaseWethUsdcProfileId =
  | 'base-uniswap-v3-weth-usdc'
  | 'base-uniswap-v3-weth-usdc-500';

/** Routes with more than one candidate pool must name their exact definition. */
export type ReviewedExplicitUniswapV3ProfileId =
  | ReviewedBaseWethUsdcProfileId
  | ReviewedUniswapV3PublicProfileId
  | 'bnb-pancakeswap-v3-usdt-btcb-500'
  | 'hyperevm-hyperswap-v3-whype-usdc-500';

/** Telegram admits more pools than the older Guard evidence type can name. */
type SelectedV3ProfileId = ReviewedUniswapV3PreTradeProfile | ReviewedExplicitUniswapV3ProfileId;

export interface ReviewedUniswapV3PreTradeRequest {
  chainId: number;
  asset: string;
  destinationAsset: string | undefined;
  /** Optional explicit reviewed pool identity for routes with multiple pools. */
  profileId?: ReviewedExplicitUniswapV3ProfileId;
  /** Exact input amount in human-readable decimal units of the input token. */
  amountIn: string;
}

export interface ReviewedUniswapV3PreTradeEvidence {
  profile: ReviewedUniswapV3PreTradeProfile;
  venue: UniswapV3CompatibleVenue;
  market: string;
  /** Direction of the bound quote inside the reviewed pool. */
  direction: UniswapV3QuoteDirection;
  sourceFreshnessSeconds: number;
  observedAt: string;
  block: UniswapV3MarketSnapshot['block'];
  contracts: Pick<
    UniswapV3MarketSnapshot['contracts'],
    'factory' | 'pool' | 'quoterV2' | 'token0' | 'token1' | 'feeTier' | 'codeIdentity'
  >;
  quote: UniswapV3MarketSnapshot['quotes'][number];
  spotToken1PerToken0: number;
  twapToken1PerToken0: number;
  twapDeviationBpsFromSpot: number;
  /** Live pool reserves at the pinned block, for venue-liquidity sizing. */
  poolBalances: UniswapV3MarketSnapshot['poolBalances'];
}

interface SelectedProfile {
  profile: SelectedV3ProfileId;
  definition: UniswapV3MarketProfile;
  direction: UniswapV3QuoteDirection;
}

function selectProfile(request: ReviewedUniswapV3PreTradeRequest): SelectedProfile | null {
  const asset = normalizedV3Symbol(request.asset);
  const destination = normalizedV3Symbol(request.destinationAsset);
  return (
    selectHyperevmProfile(request, asset, destination) ??
    selectBaseProfile(request, asset, destination) ??
    selectBnbProfile(request, asset, destination) ??
    selectEthereumProfile(request, asset, destination) ??
    selectArbitrumProfile(request, asset, destination) ??
    selectRobinhoodProfile(request, asset, destination)
  );
}

function selectRobinhoodProfile(
  request: ReviewedUniswapV3PreTradeRequest,
  asset: string,
  destination: string
): SelectedProfile | null {
  if (request.chainId !== 4663) return null;
  if (request.profileId !== 'robinhood-uniswap-v3-weth-usdg-100') return null;
  // The native gas asset is admitted under ETH alongside WETH, mirroring the
  // Base lane; only the pinned 0.01% WETH/USDG pool is ever quoted.
  if ((asset === 'ETH' || asset === 'WETH') && destination === 'USDG') {
    return {
      profile: 'robinhood-uniswap-v3-weth-usdg-100',
      definition: reviewedUniswapV3PublicProfile('robinhood-uniswap-v3-weth-usdg-100'),
      direction: 'token0-to-token1',
    };
  }
  if (asset === 'USDG' && (destination === 'WETH' || destination === 'ETH')) {
    return {
      profile: 'robinhood-uniswap-v3-weth-usdg-100',
      definition: reviewedUniswapV3PublicProfile('robinhood-uniswap-v3-weth-usdg-100'),
      direction: 'token1-to-token0',
    };
  }
  return null;
}

function selectHyperevmProfile(
  request: ReviewedUniswapV3PreTradeRequest,
  asset: string,
  destination: string
): SelectedProfile | null {
  if (request.profileId !== 'hyperevm-hyperswap-v3-whype-usdc-500') return null;
  if (request.chainId !== 999) return null;
  if ((asset === 'HYPE' || asset === 'WHYPE') && destination === 'USDC') {
    return {
      profile: 'hyperevm-hyperswap-v3-whype-usdc-500',
      definition: hyperSwapV3WhypeUsdcProfile(),
      direction: 'token0-to-token1',
    };
  }
  if (asset === 'USDC' && (destination === 'HYPE' || destination === 'WHYPE')) {
    return {
      profile: 'hyperevm-hyperswap-v3-whype-usdc-500',
      definition: hyperSwapV3WhypeUsdcProfile(),
      direction: 'token1-to-token0',
    };
  }
  return null;
}

function selectBaseProfile(
  request: ReviewedUniswapV3PreTradeRequest,
  asset: string,
  destination: string
): SelectedProfile | null {
  if (request.chainId !== 8453) return null;
  if ((asset === 'ETH' || asset === 'WETH') && destination === 'USDC') {
    if (request.profileId === 'base-uniswap-v3-weth-usdc-500') {
      return {
        profile: 'base-uniswap-v3-weth-usdc-500',
        definition: baseUniswapV3WethUsdc500Profile(),
        direction: 'token0-to-token1',
      };
    }
    return {
      profile: 'base-weth-usdc',
      definition: baseUniswapV3WethUsdcProfile(),
      direction: 'token0-to-token1',
    };
  }
  if (asset === 'USDC' && destination === 'USDT') {
    return {
      profile: 'base-pancakeswap-v3-usdc-usdt',
      definition: reviewedPancakeSwapV3Profile('base-pancakeswap-v3-usdc-usdt-100'),
      direction: 'token0-to-token1',
    };
  }
  // Reviewed reverse stable lane: the same PancakeSwap pool, quoted USDT→USDC.
  if (asset === 'USDT' && destination === 'USDC') {
    return {
      profile: 'base-pancakeswap-v3-usdc-usdt',
      definition: reviewedPancakeSwapV3Profile('base-pancakeswap-v3-usdc-usdt-100'),
      direction: 'token1-to-token0',
    };
  }
  if (request.profileId === 'base-uniswap-v3-usdc-cbbtc-500') {
    if (asset === 'USDC' && destination === 'CBBTC') {
      return {
        profile: 'base-uniswap-v3-usdc-cbbtc-500',
        definition: reviewedUniswapV3PublicProfile('base-uniswap-v3-usdc-cbbtc-500'),
        direction: 'token0-to-token1',
      };
    }
    if (asset === 'CBBTC' && destination === 'USDC') {
      return {
        profile: 'base-uniswap-v3-usdc-cbbtc-500',
        definition: reviewedUniswapV3PublicProfile('base-uniswap-v3-usdc-cbbtc-500'),
        direction: 'token1-to-token0',
      };
    }
  }
  return null;
}

function selectBnbProfile(
  request: ReviewedUniswapV3PreTradeRequest,
  asset: string,
  destination: string
): SelectedProfile | null {
  if (request.chainId !== 56) return null;
  // BNB stable lane: the reviewed BNB PancakeSwap pool, quoted USDT→USDC
  // (USDT is token0 there) and the reverse USDC→USDT direction.
  if (asset === 'USDT' && destination === 'USDC') {
    return {
      profile: 'bnb-pancakeswap-v3-usdt-usdc',
      definition: reviewedPancakeSwapV3Profile('bnb-pancakeswap-v3-usdt-usdc-100'),
      direction: 'token0-to-token1',
    };
  }
  if (asset === 'USDC' && destination === 'USDT') {
    return {
      profile: 'bnb-pancakeswap-v3-usdt-usdc',
      definition: reviewedPancakeSwapV3Profile('bnb-pancakeswap-v3-usdt-usdc-100'),
      direction: 'token1-to-token0',
    };
  }
  // BNB volatile major lane: the reviewed USDT/WBNB pool, quoted USDT→WBNB
  // (USDT is token0 there) and the reverse WBNB→USDT direction. The wrapped
  // native is admitted under either its WBNB symbol or the native BNB name,
  // mirroring how the Base lane admits ETH alongside WETH.
  if (asset === 'USDT' && (destination === 'WBNB' || destination === 'BNB')) {
    return {
      profile: 'bnb-pancakeswap-v3-usdt-wbnb',
      definition: reviewedPancakeSwapV3Profile('bnb-pancakeswap-v3-usdt-wbnb-100'),
      direction: 'token0-to-token1',
    };
  }
  if ((asset === 'WBNB' || asset === 'BNB') && destination === 'USDT') {
    return {
      profile: 'bnb-pancakeswap-v3-usdt-wbnb',
      definition: reviewedPancakeSwapV3Profile('bnb-pancakeswap-v3-usdt-wbnb-100'),
      direction: 'token1-to-token0',
    };
  }
  if (request.profileId === 'bnb-pancakeswap-v3-usdt-btcb-500') {
    if (asset === 'USDT' && destination === 'BTCB') {
      return {
        profile: 'bnb-pancakeswap-v3-usdt-btcb-500',
        definition: bnbPancakeSwapV3UsdtBtcbProfile(),
        direction: 'token0-to-token1',
      };
    }
    if (asset === 'BTCB' && destination === 'USDT') {
      return {
        profile: 'bnb-pancakeswap-v3-usdt-btcb-500',
        definition: bnbPancakeSwapV3UsdtBtcbProfile(),
        direction: 'token1-to-token0',
      };
    }
  }
  return null;
}

// Public single-chain AMM routes. Each requires an explicit profile id so a
// differently reviewed pool can never be substituted for the selected one.
function selectEthereumProfile(
  request: ReviewedUniswapV3PreTradeRequest,
  asset: string,
  destination: string
): SelectedProfile | null {
  if (request.chainId !== 1) return null;
  if (request.profileId === 'ethereum-uniswap-v3-usdc-weth-3000') {
    if (asset === 'USDC' && destination === 'WETH') {
      return {
        profile: 'ethereum-uniswap-v3-usdc-weth-3000',
        definition: reviewedUniswapV3PublicProfile('ethereum-uniswap-v3-usdc-weth-3000'),
        direction: 'token0-to-token1',
      };
    }
    if (asset === 'WETH' && destination === 'USDC') {
      return {
        profile: 'ethereum-uniswap-v3-usdc-weth-3000',
        definition: reviewedUniswapV3PublicProfile('ethereum-uniswap-v3-usdc-weth-3000'),
        direction: 'token1-to-token0',
      };
    }
  }
  if (request.profileId === 'ethereum-uniswap-v3-usdc-usdt-100') {
    if (asset === 'USDC' && destination === 'USDT') {
      return {
        profile: 'ethereum-uniswap-v3-usdc-usdt-100',
        definition: reviewedUniswapV3PublicProfile('ethereum-uniswap-v3-usdc-usdt-100'),
        direction: 'token0-to-token1',
      };
    }
    if (asset === 'USDT' && destination === 'USDC') {
      return {
        profile: 'ethereum-uniswap-v3-usdc-usdt-100',
        definition: reviewedUniswapV3PublicProfile('ethereum-uniswap-v3-usdc-usdt-100'),
        direction: 'token1-to-token0',
      };
    }
  }
  return null;
}

function selectArbitrumProfile(
  request: ReviewedUniswapV3PreTradeRequest,
  asset: string,
  destination: string
): SelectedProfile | null {
  if (request.chainId !== 42161) return null;
  if (request.profileId !== 'arbitrum-uniswap-v3-weth-usdc-500') return null;
  if (asset === 'WETH' && destination === 'USDC') {
    return {
      profile: 'arbitrum-uniswap-v3-weth-usdc-500',
      definition: reviewedUniswapV3PublicProfile('arbitrum-uniswap-v3-weth-usdc-500'),
      direction: 'token0-to-token1',
    };
  }
  if (asset === 'USDC' && destination === 'WETH') {
    return {
      profile: 'arbitrum-uniswap-v3-weth-usdc-500',
      definition: reviewedUniswapV3PublicProfile('arbitrum-uniswap-v3-weth-usdc-500'),
      direction: 'token1-to-token0',
    };
  }
  return null;
}

/**
 * Obtain a block-pinned, exact-notional quote from one reviewed Uniswap V3
 * market. It deliberately accepts only the reviewed markets and directions
 * declared above: it must never silently substitute a pool, reverse a pair
 * that is not explicitly admitted, or turn generic DEX data into evidence
 * about the caller's declared trade.
 */
export async function getReviewedUniswapV3PreTradeEvidence(
  request: ReviewedUniswapV3PreTradeRequest,
  options: { nowMs?: number; signal?: AbortSignal } = {}
): Promise<ReviewedUniswapV3PreTradeEvidence> {
  const selected = selectProfile(request);
  if (!selected) {
    throw new Error('No reviewed Uniswap V3 pre-trade profile matches this chain and route.');
  }
  const inputDecimals = reviewedV3InputDecimals(selected.direction, selected.definition);
  const rawAmount = exactV3StyleAmountInRaw('Uniswap V3', request.amountIn, inputDecimals);
  const snapshot = await getUniswapV3MarketSnapshot(
    {
      ...selected.definition,
      // Preserve the raw amount in the internal profile identity for
      // diagnostics. Caching is disabled below because this amount is an
      // untrusted per-request value and must not create retained cache keys.
      id: `${selected.definition.id}-pretrade-${selected.direction}-${rawAmount.toString()}`,
      quoteAmountsToken0: undefined,
      ...(selected.direction === 'token1-to-token0'
        ? { quoteAmountsToken1Raw: [rawAmount] }
        : { quoteAmountsToken0Raw: [rawAmount] }),
    },
    { ...options, cache: false }
  );
  const quote = reviewedV3StyleQuote('Uniswap V3', snapshot, selected.direction);
  return {
    profile: selected.profile as ReviewedUniswapV3PreTradeProfile,
    venue: snapshot.venue,
    market: snapshot.market,
    direction: quote.direction,
    sourceFreshnessSeconds: snapshot.sourceFreshnessSeconds,
    observedAt: snapshot.observedAt,
    block: snapshot.block,
    contracts: {
      factory: snapshot.contracts.factory,
      pool: snapshot.contracts.pool,
      quoterV2: snapshot.contracts.quoterV2,
      token0: snapshot.contracts.token0,
      token1: snapshot.contracts.token1,
      feeTier: snapshot.contracts.feeTier,
      ...(snapshot.contracts.codeIdentity ? { codeIdentity: snapshot.contracts.codeIdentity } : {}),
    },
    quote,
    spotToken1PerToken0: snapshot.spot.token1PerToken0,
    twapToken1PerToken0: snapshot.twap.token1PerToken0,
    twapDeviationBpsFromSpot: snapshot.twap.deviationBpsFromSpot,
    poolBalances: snapshot.poolBalances,
  };
}
