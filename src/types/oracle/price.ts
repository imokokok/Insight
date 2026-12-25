import type { OracleProvider, Blockchain } from './enums';
import type { FailureMode, ConsensusContext, OracleSignalVector } from './signals';

export interface ConfidenceInterval {
  bid: number;
  ask: number;
  widthPercentage: number;
}

type VerificationType = 'on-chain' | 'api';

export interface OnChainVerification {
  type?: VerificationType;
  contractAddress: string;
  chainId: number;
  explorerUrl: string;
  method: string;
  blockNumber?: number;
  /** Optional provider signature evidence (JSONB-compatible). */
  signature?: string;
  checksum?: string;
  signer?: string;
  oraclePubkey?: string;
  ethAddress?: string;
  feedHash?: string;
  rawValue?: string;
  sourceTimestamp?: number;
  /** Provider-native numeric scale (Pyth exponent / Stork fixed-point scale). */
  valueExponent?: number;
  /** Provider-native absolute confidence interval, when published. */
  rawConfidence?: number;
  /** Exact provider-native confidence value before numeric scaling. */
  rawConfidenceRaw?: string;
  /** Serialized provider timestamp when it exceeds JS-safe integer precision. */
  sourceTimestampNs?: string;
  /** Provider-native asset key paired with the canonical feed hash. */
  assetId?: string;
  /** Feed-level freshness and routing policy evidence. */
  maxStalenessSeconds?: number;
  priceDeviationPercent?: number;
  quoteType?: 'price' | 'reference-rate' | 'exchange-rate';
  quorumStatus?: string;
  signatureScheme?: 'ed25519' | 'secp256k1';
  recoveryId?: number;
}

interface PriceDataBase {
  symbol: string;
  price: number;
  timestamp: number;
}

export interface PriceData extends PriceDataBase {
  provider: OracleProvider;
  chain?: Blockchain;
  decimals?: number;
  confidence?: number;
  confidenceSource?: 'original' | 'estimated' | 'calculated';
  source?: string;
  change?: number;
  change24h?: number;
  change24hPercent?: number;
  high24h?: number;
  low24h?: number;
  confidenceInterval?: ConfidenceInterval;
  dataSource?: 'real' | 'mock' | 'api' | 'fallback';
  verification?: OnChainVerification;
  // Chainlink Feed metadata
  roundId?: string;
  answeredInRound?: string;
  version?: string;
  startedAt?: number;
  // Price feed metadata
  priceId?: string;
  exponent?: number;
  conf?: number;
  publishTime?: number;
  // API3 metadata
  dapiName?: string;
  proxyAddress?: string;
  dataAge?: number;
  // Supra metadata
  pairIndex?: number;
  // Provider feed metadata
  feedId?: string;
  numOracles?: number;
  /** Whether the provider payload was cryptographically signed. */
  verificationLevel?: 'signed' | 'unsigned';
  /** Target chain block for a same-block observation (architecture §88/§89). */
  blockNumber?: number;
  /** Source time for a public reference observation, when independently known. */
  feedObservation?: {
    sourceType: 'push_oracle' | 'pull_oracle' | 'unknown';
    sourceUpdatedAtMs: number | null;
    observedAtMs: number;
    status: 'fresh' | 'unknown';
  };
  /** Explicit quorum gate for auxiliary or informational sources. */
  countsTowardOracleQuorum?: boolean;
  // TWAP metadata
  poolAddress?: string;
  feeTier?: number;
  sqrtPriceX96?: string;
  tick?: number;
  twapInterval?: number;
  twapPrice?: number;
  spotPrice?: number;
  liquidity?: string;
  // Reflector metadata
  resolution?: number;
  contractVersion?: number;
  ingestionTimestamp?: number;
  metadataFallback?: boolean;
  failureMode?: FailureMode;
  signalVector?: OracleSignalVector;
  consensusContext?: ConsensusContext;
}

export interface SnapshotStats {
  avgPrice: number;
  weightedAvgPrice: number;
  maxPrice: number;
  minPrice: number;
  medianPrice?: number;
  priceRange: number;
  variance: number;
  standardDeviation: number;
  standardDeviationPercent: number;
}
