'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';

import { ArrowDownRight, CircleHelp, RefreshCw } from 'lucide-react';
import { z } from 'zod';

import { isUsdDenominatedFeedSymbol } from '@/lib/oracles/utils/oracleDataUtils';

import {
  CoverageDiagnosticEnvelopeSchema,
  CoverageRegistryEnvelopeSchema,
  type CoverageDiagnostic,
  type CoverageRegistryEnvelope,
} from './coverageRegistrySchema';

type RegistryState = 'loading' | 'available' | 'unavailable' | 'invalid';
type DiagnosticState = 'idle' | 'loading' | 'available' | 'unavailable' | 'error';

const AssetInputSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/);

function getRegistryFailureMessage(status: number): string {
  return status === 503
    ? 'The coverage registry is currently unavailable. Support is unknown while it is offline.'
    : 'The coverage registry could not be loaded. Please try again shortly.';
}

async function readDiagnostic(
  asset: string,
  chainId: string
): Promise<{ kind: 'available'; value: CoverageDiagnostic } | { kind: 'unavailable' | 'error' }> {
  try {
    const response = await fetch(
      `/api/v1/coverage?asset=${encodeURIComponent(asset)}&chainId=${encodeURIComponent(chainId)}`,
      { credentials: 'omit', cache: 'no-store' }
    );
    if (response.status === 503) return { kind: 'unavailable' };
    if (!response.ok) return { kind: 'error' };

    const result = CoverageDiagnosticEnvelopeSchema.safeParse((await response.json()) as unknown);
    if (!result.success) return { kind: 'error' };
    return { kind: 'available', value: result.data.data.diagnostic };
  } catch {
    return { kind: 'error' };
  }
}

function assetFromFeedSymbol(symbol: string): string {
  return symbol.split('/')[0]?.trim() ?? '';
}

function formatEvidenceChain(chain: string, chainId: number): string {
  const readableName = chain
    .replaceAll('-', ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
  return `${readableName} · Chain ID ${chainId}`;
}

function formatCount(value: number): string {
  return new Intl.NumberFormat().format(value);
}

export function CoverageRegistryExplorer() {
  const [registry, setRegistry] = useState<CoverageRegistryEnvelope['data'] | null>(null);
  const [registryState, setRegistryState] = useState<RegistryState>('loading');
  const [registryMessage, setRegistryMessage] = useState('');
  const [registryReceivedAt, setRegistryReceivedAt] = useState<string | null>(null);
  const [asset, setAsset] = useState('');
  const [chainId, setChainId] = useState('');
  const [diagnostic, setDiagnostic] = useState<CoverageDiagnostic | null>(null);
  const [diagnosticState, setDiagnosticState] = useState<DiagnosticState>('idle');
  const [diagnosticMessage, setDiagnosticMessage] = useState('');

  useEffect(() => {
    const controller = new AbortController();

    void (async () => {
      try {
        const response = await fetch('/api/v1/coverage', {
          credentials: 'omit',
          signal: controller.signal,
        });
        if (!response.ok) {
          setRegistryState(response.status === 503 ? 'unavailable' : 'invalid');
          setRegistryMessage(getRegistryFailureMessage(response.status));
          return;
        }

        const result = CoverageRegistryEnvelopeSchema.safeParse((await response.json()) as unknown);
        if (!result.success) {
          setRegistryState('invalid');
          setRegistryMessage('The registry returned an unexpected response. Support is unknown.');
          return;
        }

        const payload = result.data.data;
        setRegistry(payload);
        setRegistryReceivedAt(new Date().toISOString());
        setRegistryState('available');

        const firstRegisteredSymbol = payload.bySymbol.find(
          (row) => isUsdDenominatedFeedSymbol(row.symbol) && row.chains.some((id) => id > 0)
        );
        const firstChainId = firstRegisteredSymbol?.chains.find((id) => id > 0);
        if (firstRegisteredSymbol && firstChainId) {
          const firstAsset = assetFromFeedSymbol(firstRegisteredSymbol.symbol);
          setAsset(firstAsset);
          setChainId(String(firstChainId));
          setDiagnosticState('loading');
          const firstResult = await readDiagnostic(firstAsset, String(firstChainId));
          if (controller.signal.aborted) return;
          if (firstResult.kind === 'available') {
            setDiagnostic(firstResult.value);
            setDiagnosticState('available');
          } else if (firstResult.kind === 'unavailable') {
            setDiagnosticState('unavailable');
            setDiagnosticMessage(
              'The registry became unavailable during this lookup. Support is unknown.'
            );
          } else {
            setDiagnosticState('error');
            setDiagnosticMessage('The registry result could not be validated. Please retry.');
          }
        }
      } catch {
        if (controller.signal.aborted) return;
        setRegistryState('unavailable');
        setRegistryMessage('The coverage registry could not be reached. Support is unknown.');
      }
    })();

    return () => controller.abort();
  }, []);

  const availableAssets = useMemo(
    () =>
      Array.from(
        new Set(
          (registry?.bySymbol ?? []).map((row) => assetFromFeedSymbol(row.symbol)).filter(Boolean)
        )
      ).sort(),
    [registry]
  );

  const evidenceChains = useMemo(
    () => (registry?.byChain ?? []).filter((row) => row.chainId > 0),
    [registry]
  );

  const registeredProviders = diagnostic?.providers.filter((provider) => provider.registered) ?? [];

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const normalizedAsset = AssetInputSchema.safeParse(asset.toUpperCase());
    if (!normalizedAsset.success || !chainId) {
      setDiagnosticState('error');
      setDiagnosticMessage('Enter a valid asset symbol and choose an evidence chain.');
      return;
    }

    setDiagnostic(null);
    setDiagnosticMessage('');
    setDiagnosticState('loading');
    const result = await readDiagnostic(normalizedAsset.data, chainId);
    if (result.kind === 'available') {
      setDiagnostic(result.value);
      setDiagnosticState('available');
    } else if (result.kind === 'unavailable') {
      setDiagnosticState('unavailable');
      setDiagnosticMessage(
        'The coverage registry is currently unavailable. Support is unknown while it is offline.'
      );
    } else {
      setDiagnosticState('error');
      setDiagnosticMessage('We could not verify the registry response. Please retry.');
    }
  }

  return (
    <div className="border border-slate-900/15 bg-white/75">
      <div className="grid border-b border-slate-900/10 bg-slate-950/[0.025] md:grid-cols-[1fr_auto] md:items-center md:gap-6">
        <div className="p-5 sm:p-7">
          <p className="font-mono text-[10px] font-semibold uppercase tracking-[0.16em] text-blue-700">
            Public registry · Read only
          </p>
          <h3 className="mt-3 text-xl font-semibold tracking-tight text-slate-950 sm:text-2xl">
            Explore feed coverage
          </h3>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600">
            Check whether Insight lists oracle feeds for an asset on a specific evidence chain. This
            lookup reads registry membership only; it does not call price providers.
          </p>
        </div>
        {registry?.summary ? (
          <div className="grid grid-cols-2 border-t border-slate-900/10 sm:grid-cols-4 md:border-l md:border-t-0">
            {[
              ['Feeds', registry.summary.totalFeeds],
              ['Providers', registry.summary.totalProviders],
              ['Symbols', registry.summary.totalSymbols],
              ['Chains', registry.summary.totalChains],
            ].map(([label, value]) => (
              <div
                key={label}
                className="min-w-24 border-b border-r border-slate-900/10 p-4 last:border-r-0"
              >
                <p className="font-mono text-[9px] uppercase tracking-[0.14em] text-slate-500">
                  {label}
                </p>
                <p className="mt-1 text-xl font-semibold tabular-nums text-slate-950">
                  {formatCount(Number(value))}
                </p>
              </div>
            ))}
          </div>
        ) : null}
        {registryReceivedAt ? (
          <p className="border-t border-slate-900/10 px-5 py-3 text-[11px] leading-relaxed text-slate-500 md:col-span-2 md:px-7">
            Response received {new Date(registryReceivedAt).toLocaleString()}. The API may cache
            this response and does not publish the registry source-update time.
          </p>
        ) : null}
      </div>

      {registryState === 'loading' ? (
        <div className="p-6 text-sm text-slate-600" role="status">
          Loading the public coverage registry…
        </div>
      ) : registryState !== 'available' || !registry ? (
        <div className="m-5 border border-amber-700/25 bg-amber-50 p-5 text-sm leading-relaxed text-amber-950 sm:m-7">
          <p className="font-semibold">Coverage is unknown right now</p>
          <p className="mt-1">{registryMessage}</p>
        </div>
      ) : registry.summary.totalFeeds === 0 ? (
        <div className="m-5 border border-slate-900/15 bg-slate-50 p-5 text-sm leading-relaxed text-slate-700 sm:m-7">
          The registry returned successfully and currently lists zero active feeds. That is
          different from an unavailable registry.
        </div>
      ) : (
        <div className="grid lg:grid-cols-[0.8fr_1.2fr]">
          <form
            className="border-b border-slate-900/10 p-5 sm:p-7 lg:border-b-0 lg:border-r"
            onSubmit={handleSubmit}
          >
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.15em] text-slate-500">
                01 / Lookup
              </span>
              <span className="h-px flex-1 bg-slate-900/10" />
            </div>
            <label
              htmlFor="coverage-asset"
              className="mt-6 block text-sm font-semibold text-slate-900"
            >
              Asset symbol
            </label>
            <input
              id="coverage-asset"
              list="coverage-assets"
              autoComplete="off"
              maxLength={32}
              value={asset}
              onChange={(event) => setAsset(event.target.value.toUpperCase())}
              placeholder="For example, ETH"
              className="mt-2 min-h-12 w-full border border-slate-900/20 bg-white px-3 text-sm text-slate-950 outline-none transition focus:border-blue-700 focus:ring-2 focus:ring-blue-700/15"
            />
            <datalist id="coverage-assets">
              {availableAssets.map((availableAsset) => (
                <option key={availableAsset} value={availableAsset} />
              ))}
            </datalist>

            <label
              htmlFor="coverage-chain"
              className="mt-5 block text-sm font-semibold text-slate-900"
            >
              Evidence chain
            </label>
            <select
              id="coverage-chain"
              value={chainId}
              onChange={(event) => setChainId(event.target.value)}
              className="mt-2 min-h-12 w-full border border-slate-900/20 bg-white px-3 text-sm text-slate-950 outline-none transition focus:border-blue-700 focus:ring-2 focus:ring-blue-700/15"
            >
              <option value="">Choose a chain</option>
              {evidenceChains.map((chain) => (
                <option key={chain.chainId} value={chain.chainId}>
                  Chain ID {chain.chainId} · {chain.providerCount} providers · {chain.symbolCount}{' '}
                  symbols
                </option>
              ))}
            </select>
            <button
              type="submit"
              disabled={diagnosticState === 'loading' || !asset.trim() || !chainId}
              className="mt-6 inline-flex min-h-11 w-full items-center justify-center gap-2 border border-blue-700 bg-blue-700 px-4 py-2.5 text-sm font-semibold text-white transition hover:border-slate-950 hover:bg-slate-950 disabled:cursor-not-allowed disabled:opacity-55"
            >
              <RefreshCw
                className={`h-4 w-4 ${diagnosticState === 'loading' ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              {diagnosticState === 'loading' ? 'Checking registry…' : 'Check registry coverage'}
            </button>
            <p className="mt-4 text-xs leading-relaxed text-slate-500">
              No API key is sent. This public lookup never enables <code>probe=true</code>.
            </p>
          </form>

          <div className="min-h-[22rem] p-5 sm:p-7" aria-live="polite">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[10px] font-semibold uppercase tracking-[0.15em] text-slate-500">
                02 / Registry result
              </span>
              <span className="h-px flex-1 bg-slate-900/10" />
            </div>

            {diagnosticState === 'idle' || diagnosticState === 'loading' ? (
              <div className="mt-8 flex min-h-36 items-center justify-center border border-dashed border-slate-900/15 bg-slate-50/70 px-5 text-center text-sm text-slate-600">
                {diagnosticState === 'loading'
                  ? 'Reading registry membership for this asset and chain…'
                  : 'Choose an asset and evidence chain to inspect registry membership.'}
              </div>
            ) : diagnosticState === 'unavailable' || diagnosticState === 'error' ? (
              <div className="mt-8 border border-amber-700/25 bg-amber-50 p-5 text-sm leading-relaxed text-amber-950">
                <p className="font-semibold">
                  {diagnosticState === 'unavailable'
                    ? 'Support is unknown'
                    : 'Could not complete lookup'}
                </p>
                <p className="mt-1">{diagnosticMessage}</p>
              </div>
            ) : diagnostic ? (
              <div className="mt-6">
                <div className="flex flex-wrap items-start justify-between gap-4 border-b border-slate-900/10 pb-5">
                  <div>
                    <p className="font-mono text-[10px] uppercase tracking-[0.14em] text-slate-500">
                      Requested combination
                    </p>
                    <h4 className="mt-2 text-2xl font-semibold tracking-tight text-slate-950">
                      {diagnostic.asset} <span className="text-slate-400">/</span>{' '}
                      {formatEvidenceChain(diagnostic.evidenceChain, diagnostic.evidenceChainId)}
                    </h4>
                  </div>
                  <span className="inline-flex items-center border border-blue-700/25 bg-blue-50 px-2.5 py-1.5 font-mono text-[10px] font-semibold uppercase tracking-[0.1em] text-blue-800">
                    Registry only · unsigned
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-px border border-slate-900/10 bg-slate-900/10 sm:grid-cols-3">
                  {[
                    ['Registered providers', diagnostic.registeredCount],
                    ['Live response', 'Not checked'],
                    ['Freshness', 'Not evaluated'],
                  ].map(([label, value]) => (
                    <div key={label} className="bg-white p-4">
                      <p className="font-mono text-[9px] uppercase tracking-[0.13em] text-slate-500">
                        {label}
                      </p>
                      <p className="mt-1 text-sm font-semibold text-slate-900">{value}</p>
                    </div>
                  ))}
                </div>

                <div className="mt-5">
                  <p className="text-sm font-semibold text-slate-900">
                    Registered providers for this combination
                  </p>
                  {registeredProviders.length > 0 ? (
                    <div className="mt-3 overflow-x-auto border border-slate-900/10">
                      <table className="w-full min-w-[420px] border-collapse text-left text-xs">
                        <thead className="bg-slate-50 text-[10px] uppercase tracking-[0.1em] text-slate-500">
                          <tr>
                            <th scope="col" className="px-3 py-2 font-semibold">
                              Provider
                            </th>
                            <th scope="col" className="px-3 py-2 font-semibold">
                              Registry scope
                            </th>
                            <th scope="col" className="px-3 py-2 font-semibold">
                              Status
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-900/10 bg-white">
                          {registeredProviders.map((provider) => (
                            <tr key={provider.provider}>
                              <th scope="row" className="px-3 py-3 font-semibold text-slate-900">
                                {provider.provider}
                              </th>
                              <td className="px-3 py-3 text-slate-600">
                                {provider.registrationScope === 'exact_chain'
                                  ? `Exact match · ${diagnostic.evidenceChain}`
                                  : 'Adapter / chain-agnostic'}
                              </td>
                              <td className="px-3 py-3">
                                <span className="inline-flex border border-blue-700/20 bg-blue-50 px-2 py-1 font-mono text-[9px] font-semibold uppercase tracking-[0.08em] text-blue-800">
                                  Registered
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <p className="mt-2 text-sm leading-relaxed text-slate-600">
                      No matching feed registration was found for this asset and evidence chain.
                      This registry result does not establish protocol or scenario support.
                    </p>
                  )}
                </div>

                <div className="mt-5 flex items-start gap-2 border-l-2 border-amber-500 bg-amber-50/70 p-3 text-xs leading-relaxed text-amber-950">
                  <CircleHelp className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <p>
                    Diagnostic generated {new Date(diagnostic.sampledAt).toLocaleString()}. This is
                    not a provider observation time. No source was queried; the record is unsigned,
                    and freshness was not evaluated.
                  </p>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      )}

      <div className="flex items-start gap-3 border-t border-slate-900/10 bg-slate-50/70 px-5 py-4 text-xs leading-relaxed text-slate-600 sm:px-7">
        <ArrowDownRight className="mt-0.5 h-4 w-4 shrink-0 text-blue-700" aria-hidden="true" />
        <p>
          Registry coverage describes oracle feed registration. It does not by itself confirm a
          protocol integration, live availability, data freshness, settlement-chain coverage, or a
          signed assessment.
        </p>
      </div>
    </div>
  );
}
