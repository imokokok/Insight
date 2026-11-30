'use client';

import { useEffect, useMemo, useRef, useState } from 'react';

import { calculateConsensusPrice } from '@/lib/analytics/consensusPrice';
import { oracleColors } from '@/lib/constants';
import { DASHBOARD_ASSETS } from '@/lib/home/dashboardConstants';
import type { DashboardPriceItem, ServerDashboardData } from '@/lib/home/dashboardData';
import type { OracleReputation } from '@/lib/oracles/services/reputationService';
import { roundTo } from '@/lib/utils/format';
import { Blockchain, OracleProvider, type PriceData } from '@/types/oracle';

import { AssetTable } from './AssetTable';
import { ConsensusCore } from './ConsensusCore';
import { LiveStatusStrip } from './LiveStatusStrip';
import { OracleHealthGrid } from './OracleHealthGrid';

import type { AssetConsensusData } from './types';

const ORACLES = new Set<string>(Object.values(OracleProvider));
const BLOCKCHAINS = new Set<string>(Object.values(Blockchain));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isDashboardPrice(value: unknown): value is PriceData {
  return (
    isRecord(value) &&
    typeof value.symbol === 'string' &&
    isFiniteNumber(value.price) &&
    isFiniteNumber(value.timestamp) &&
    typeof value.provider === 'string' &&
    ORACLES.has(value.provider) &&
    (value.chain === undefined || (typeof value.chain === 'string' && BLOCKCHAINS.has(value.chain)))
  );
}

function isDashboardPriceItem(value: unknown): value is DashboardPriceItem {
  return (
    isRecord(value) &&
    typeof value.provider === 'string' &&
    typeof value.symbol === 'string' &&
    (value.price === null || isDashboardPrice(value.price)) &&
    (value.error === null || typeof value.error === 'string')
  );
}

function isOracleReputation(value: unknown): value is OracleReputation {
  return (
    isRecord(value) &&
    typeof value.provider === 'string' &&
    ORACLES.has(value.provider) &&
    [
      'overall_score',
      'accuracy_score',
      'uptime_percentage',
      'avg_latency_ms',
      'avg_deviation_pct',
      'reliability_score',
      'freshness_score',
      'total_queries',
      'failed_queries',
      'supported_symbols_count',
      'supported_chains_count',
    ].every((key) => isFiniteNumber(value[key])) &&
    (value.last_calculated_at === null || typeof value.last_calculated_at === 'string')
  );
}

function parseDashboardResponse(payload: unknown): ServerDashboardData | null {
  if (!isRecord(payload) || payload.success !== true || !isRecord(payload.data)) return null;
  const data = payload.data;
  if (
    !Array.isArray(data.prices) ||
    !data.prices.every(isDashboardPriceItem) ||
    !isFiniteNumber(data.fetchedAt) ||
    typeof data.hasError !== 'boolean' ||
    !Array.isArray(data.mainOracles) ||
    !data.mainOracles.every((value) => typeof value === 'string' && ORACLES.has(value)) ||
    !Array.isArray(data.reputations) ||
    !data.reputations.every(isOracleReputation)
  ) {
    return null;
  }
  return data as unknown as ServerDashboardData;
}

type DashboardRefreshDiagnostic =
  | { kind: 'http'; status: number }
  | { kind: 'invalid_json' }
  | { kind: 'invalid_envelope' }
  | { kind: 'api_failure' }
  | { kind: 'invalid_data'; paths: string[] };

class DashboardRefreshFailure extends Error {
  constructor(readonly diagnostic: DashboardRefreshDiagnostic) {
    super('Dashboard refresh failed');
    this.name = 'DashboardRefreshFailure';
  }
}

async function fetchDashboardSnapshot(signal?: AbortSignal): Promise<ServerDashboardData> {
  const response = await fetch('/api/home/dashboard', { signal });
  if (!response.ok) {
    throw new DashboardRefreshFailure({ kind: 'http', status: response.status });
  }

  let responseBody: unknown;
  try {
    responseBody = await response.json();
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new DashboardRefreshFailure({ kind: 'invalid_json' });
  }

  if (!isRecord(responseBody) || typeof responseBody.success !== 'boolean') {
    throw new DashboardRefreshFailure({ kind: 'invalid_envelope' });
  }
  if (!responseBody.success) throw new DashboardRefreshFailure({ kind: 'api_failure' });
  const data = parseDashboardResponse(responseBody);
  if (!data) throw new DashboardRefreshFailure({ kind: 'invalid_data', paths: ['dashboard'] });
  return data;
}

function computeAssetData(results: DashboardPriceItem[], symbol: string): AssetConsensusData {
  const symbolResults = results.filter((result) => result.symbol === symbol);
  const validPrices = symbolResults
    .filter((result) => result.price !== null && result.price.price > 0)
    .map((result) => ({
      provider: result.provider as OracleProvider,
      price: result.price!.price,
      timestamp: result.price!.timestamp,
    }));

  if (validPrices.length === 0) {
    return {
      symbol,
      consensusPrice: 0,
      priceRange: { min: 0, max: 0, spreadPercent: 0 },
      providerCount: 0,
      totalProviders: symbolResults.length,
      lastUpdatedAt: 0,
      sources: [],
    };
  }

  const prices = validPrices.map((price) => price.price);
  const minPrice = Math.min(...prices);
  const maxPrice = Math.max(...prices);
  const avgPrice = prices.reduce((sum, price) => sum + price, 0) / prices.length;
  const spreadPercent = avgPrice > 0 ? ((maxPrice - minPrice) / avgPrice) * 100 : 0;
  const consensus = calculateConsensusPrice(validPrices, 'median', symbol);

  return {
    symbol,
    consensusPrice: consensus.price,
    priceRange: { min: minPrice, max: maxPrice, spreadPercent: roundTo(spreadPercent, 4) },
    providerCount: validPrices.length,
    totalProviders: symbolResults.length,
    lastUpdatedAt: Math.max(...validPrices.map((price) => price.timestamp)),
    sources: validPrices.map((price) => ({
      ...price,
      color: oracleColors[price.provider] ?? '#888888',
    })),
  };
}

function HomeLiveDashboardContent({ initialData }: { initialData: ServerDashboardData }) {
  const [now, setNow] = useState(initialData.fetchedAt);
  const [dashboardData, setDashboardData] = useState(initialData);
  const [isLoading, setIsLoading] = useState(initialData.prices.length === 0);
  const [dataIssue, setDataIssue] = useState<string | null>(null);
  const lastFetchedAt = useRef(initialData.fetchedAt);
  const lastFailureKey = useRef<string | null>(null);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => setNow(Date.now()));
    const clockTimer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearInterval(clockTimer);
    };
  }, []);

  useEffect(() => {
    let active = true;
    let controller: AbortController | null = null;

    const refresh = async () => {
      if (document.visibilityState === 'hidden') return;
      controller?.abort();
      controller = new AbortController();
      try {
        const nextData = await fetchDashboardSnapshot(controller.signal);
        if (!active) return;
        lastFailureKey.current = null;
        lastFetchedAt.current = nextData.fetchedAt;
        setDashboardData(nextData);
        setDataIssue(
          nextData.prices.length === 0 && nextData.reputations.length === 0
            ? 'No current source observations were returned. Insight will retry automatically; do not treat this as a provider outage.'
            : null
        );
      } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) {
          const diagnostic: DashboardRefreshDiagnostic | { kind: 'network' | 'unexpected' } =
            error instanceof DashboardRefreshFailure
              ? error.diagnostic
              : error instanceof TypeError
                ? { kind: 'network' }
                : { kind: 'unexpected' };
          const failureKey = JSON.stringify(diagnostic);
          if (lastFailureKey.current !== failureKey) {
            // Keep production diagnostics limited to status and schema paths:
            // never log response bodies, prices, provider error text, or headers.
            console.warn('[home-dashboard] refresh failed', diagnostic);
            lastFailureKey.current = failureKey;
          }
          // Keep the last complete snapshot visible during transient failures, but
          // never let an empty dashboard masquerade as a provider-health verdict.
          setDataIssue(
            'Live source data is temporarily unavailable. Insight will retry automatically; any observations still shown may be older than the latest check.'
          );
        }
      } finally {
        if (active) setIsLoading(false);
      }
    };

    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastFetchedAt.current >= 60_000) {
        void refresh();
      }
    };

    if (initialData.prices.length === 0 || initialData.hasError) void refresh();
    const refreshTimer = window.setInterval(() => void refresh(), 60_000);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refreshWhenVisible);

    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(refreshTimer);
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [initialData.hasError, initialData.prices.length]);

  const currentData = dashboardData;
  const results = currentData.prices;
  const mainOracles = currentData.mainOracles;
  const assetData = useMemo(
    () => DASHBOARD_ASSETS.map((symbol) => computeAssetData(results, symbol)),
    [results]
  );
  const activeProviders = useMemo(
    () =>
      new Set(results.filter((result) => result.price !== null).map((result) => result.provider))
        .size,
    [results]
  );
  const avgSpread = useMemo(() => {
    const spreads = assetData
      .filter((asset) => asset.priceRange.spreadPercent > 0)
      .map((asset) => asset.priceRange.spreadPercent);
    return spreads.length > 0
      ? spreads.reduce((sum, spread) => sum + spread, 0) / spreads.length
      : 0;
  }, [assetData]);
  const healthyCount = assetData.filter(
    (asset) => asset.priceRange.spreadPercent <= 0.5 && asset.providerCount > 0
  ).length;
  const lastObservedAt = Math.max(0, ...assetData.map((asset) => asset.lastUpdatedAt));

  return (
    <>
      <section id="live-evidence" className="home-chapter scroll-mt-20 py-16 sm:py-20 lg:py-28">
        <div className="mb-8 grid gap-5 lg:grid-cols-[0.7fr_1.3fr] lg:items-end">
          <p className="home-kicker">Source evidence / 01</p>
          <div>
            <h2 className="home-section-title">Look at the sources, not only the result.</h2>
            <p className="mt-3 max-w-2xl text-base leading-relaxed text-slate-600">
              A price consensus is more useful when its spread, provider coverage, and observation
              time are visible at the same moment.
            </p>
          </div>
        </div>
        <LiveStatusStrip
          activeProviders={activeProviders}
          totalProviders={mainOracles.length}
          avgSpread={avgSpread}
          healthyCount={healthyCount}
          totalAssets={DASHBOARD_ASSETS.length}
          lastObservedAt={lastObservedAt}
          now={now}
          updateInterval="60s"
        />
        {dataIssue && (
          <p
            role="status"
            className="mt-4 border-l-2 border-amber-500 bg-amber-50/80 px-4 py-3 text-sm leading-relaxed text-amber-950"
          >
            <span className="mr-2 font-mono text-xs font-semibold uppercase tracking-[0.12em] text-amber-700">
              Data note
            </span>
            {dataIssue}
          </p>
        )}
        <div className="mt-6">
          <ConsensusCore assets={assetData} />
        </div>
        <div className="mt-6">
          <AssetTable assets={assetData} isLoading={isLoading} now={now} />
        </div>
      </section>

      <section className="home-chapter border-t border-slate-900/10 py-16 sm:py-20 lg:py-28">
        <div className="mb-8 grid gap-5 lg:grid-cols-[0.7fr_1.3fr] lg:items-end">
          <p className="home-kicker">Network behaviour / 02</p>
          <div>
            <h2 className="home-section-title">
              The network should be as observable as the price.
            </h2>
            <p className="mt-3 max-w-2xl text-base leading-relaxed text-slate-600">
              Review provider health, coverage, and deviation context before you let a feed inform a
              critical decision.
            </p>
          </div>
        </div>
        <OracleHealthGrid
          now={now}
          reputations={currentData.reputations}
          isLoading={isLoading && currentData.reputations.length === 0}
          dataState={
            currentData.reputations.length > 0 ? 'available' : isLoading ? 'loading' : 'unavailable'
          }
          unavailableMessage={dataIssue}
          displayLimit={5}
        />
      </section>
    </>
  );
}

export function HomeLiveDashboard({ initialData }: { initialData: ServerDashboardData }) {
  return <HomeLiveDashboardContent initialData={initialData} />;
}
