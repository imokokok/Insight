'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import Link from 'next/link';

import { ArrowRight, CheckCircle2, Loader2, RefreshCw, ShieldCheck, XCircle } from 'lucide-react';
import { verifyReceipt } from 'verify-insight-receipt';
import { z } from 'zod';

import { EditorialWorkspaceHeader, EvidenceProcessRail } from '@/components/editorial';
import { shortAddress } from '@/components/verifiability/verifyReceipt';
import {
  apiErrorMessage,
  parseApiEnvelope,
  requireApiData,
} from '@/lib/api/client/responseValidation';

import type { KeyRegistry, RoutableAttestation, VerifyResult } from 'verify-insight-receipt';

type Status = 'idle' | 'loading' | 'done' | 'error';
type Mode = 'sample' | 'paste';

interface DemoState {
  status: Status;
  result?: VerifyResult;
  attestation?: unknown;
  registry?: KeyRegistry;
  error?: string;
}

const KEY_STATUS_STYLES: Record<string, string> = {
  valid: 'bg-emerald-50 text-emerald-700',
  revoked: 'bg-red-50 text-red-700',
  unknown_key: 'bg-amber-50 text-amber-700',
  outside_window: 'bg-amber-50 text-amber-700',
  not_checked: 'bg-slate-100 text-slate-600',
};

const KeyEntrySchema = z.object({
  key_id: z.string(),
  public_key: z.string(),
  algorithm: z.literal('EIP-712/secp256k1').optional(),
  validFrom: z.string(),
  validUntil: z.string().nullable(),
  revoked: z.boolean(),
  note: z.string().optional(),
  role: z.enum(['attester', 'sample']).optional(),
});

const KeyRegistrySchema: z.ZodType<KeyRegistry> = z.object({
  keys: z.array(KeyEntrySchema).optional(),
  public_keys: z.array(KeyEntrySchema).optional(),
  revoked: z
    .array(z.object({ key_id: z.string(), revoked_at: z.string(), reason: z.string() }))
    .optional(),
  revoked_keys: z
    .array(z.object({ key_id: z.string(), revoked_at: z.string(), reason: z.string() }))
    .optional(),
});

const RoutableAttestationSchema: z.ZodType<RoutableAttestation> = z
  .object({
    uid: z.string(),
    schemaVersion: z.number(),
    attester: z.string(),
    data: z.record(z.string(), z.unknown()),
    signature: z.string().optional(),
    eip712: z.object({ primaryType: z.string().optional() }).optional(),
    type: z.string().optional(),
    validForSeconds: z.number().optional(),
  })
  .passthrough();

const SampleAttestationSchema = z.object({ attestation: RoutableAttestationSchema });

function fmtTime(ts: number | null): string {
  if (ts == null) return '—';
  return new Date(ts * 1000).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
}

function fetchRegistry(): Promise<KeyRegistry | undefined> {
  return fetch('/.well-known/oracle-keys.json')
    .then(async (res) => {
      if (!res.ok) return undefined;
      const parsed = KeyRegistrySchema.safeParse(await res.json());
      return parsed.success ? parsed.data : undefined;
    })
    .catch(() => undefined);
}

export default function VerifyClient() {
  const [mode, setMode] = useState<Mode>('sample');
  const [pastedInput, setPastedInput] = useState('');
  const [state, setState] = useState<DemoState>({ status: 'loading' });
  const activeRequest = useRef(0);

  const selectMode = (nextMode: Mode) => {
    if (nextMode === mode) return;
    activeRequest.current += 1;
    setMode(nextMode);
    setState({ status: nextMode === 'sample' ? 'loading' : 'idle' });
  };

  // All verification goes through the library — this component never
  // re-implements any crypto. It only supplies the receipt + the public
  // key registry and renders whatever the library decides.
  const verifyAttestation = useCallback(
    async (
      attestation: RoutableAttestation,
      registry: KeyRegistry | undefined,
      requestId: number
    ) => {
      const result = await verifyReceipt(attestation, registry ? { keyRegistry: registry } : {});
      if (activeRequest.current === requestId) {
        setState({ status: 'done', result, attestation, registry });
      }
    },
    []
  );

  const runSample = useCallback(async () => {
    const requestId = ++activeRequest.current;
    try {
      const [sampleRes, registry] = await Promise.all([
        fetch('/api/v1/safety/attestation/sample'),
        fetchRegistry(),
      ]);

      if (!sampleRes.ok) {
        let msg = `Sample endpoint returned ${sampleRes.status}.`;
        try {
          const body = parseApiEnvelope(await sampleRes.json(), 'Sample receipt response');
          msg = apiErrorMessage(body, msg);
        } catch {
          /* ignore parse errors, keep the status message */
        }
        if (activeRequest.current === requestId) setState({ status: 'error', error: msg });
        return;
      }

      const sampleBody = parseApiEnvelope(await sampleRes.json(), 'Sample receipt response');
      if (!sampleBody.success)
        throw new Error(apiErrorMessage(sampleBody, 'Sample request failed.'));
      const { attestation } = requireApiData(
        sampleBody,
        SampleAttestationSchema,
        'Sample receipt response'
      );

      await verifyAttestation(attestation, registry, requestId);
    } catch (err) {
      if (activeRequest.current === requestId) {
        setState({
          status: 'error',
          error: err instanceof Error ? err.message : 'Network error while verifying.',
        });
      }
    }
  }, [verifyAttestation]);

  const runPaste = useCallback(async () => {
    const requestId = ++activeRequest.current;
    let attestation: RoutableAttestation;
    try {
      attestation = RoutableAttestationSchema.parse(JSON.parse(pastedInput));
    } catch {
      if (activeRequest.current === requestId) {
        setState({ status: 'error', error: 'Receipt is not valid JSON.' });
      }
      return;
    }
    try {
      const registry = await fetchRegistry();
      await verifyAttestation(attestation, registry, requestId);
    } catch (err) {
      if (activeRequest.current === requestId) {
        setState({
          status: 'error',
          error: err instanceof Error ? err.message : 'Network error while verifying.',
        });
      }
    }
  }, [pastedInput, verifyAttestation]);

  useEffect(() => {
    if (mode !== 'sample') return;
    const timer = window.setTimeout(() => void runSample(), 0);
    return () => window.clearTimeout(timer);
  }, [mode, runSample]);

  const result = state.status === 'done' ? state.result : undefined;
  const verified = !!result && result.code === 'ok' && result.keyStatus === 'valid';

  const signerRole =
    result && state.registry
      ? (() => {
          const keys = (state.registry.public_keys ?? state.registry.keys ?? []) as Array<{
            public_key?: string;
            role?: string;
          }>;
          const entry = keys.find(
            (k) => k.public_key?.toLowerCase() === result.attester?.toLowerCase()
          );
          return entry?.role;
        })()
      : undefined;

  const runCurrent = mode === 'sample' ? runSample : runPaste;

  return (
    <div className="editorial-workspace evidence-workbench trust-workbench verify-workbench min-h-screen">
      <div className="editorial-frame mx-auto max-w-[1440px] px-5 pb-20 pt-4 sm:px-8 lg:px-12 lg:pb-28">
        <nav
          aria-label="Evidence navigation"
          className="mb-5 flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-900/10 pb-3 text-xs"
        >
          <Link href="/coverage" className="font-semibold text-blue-700 hover:text-blue-950">
            Coverage &amp; Evidence
          </Link>
          <span aria-hidden="true" className="text-slate-400">
            /
          </span>
          <span className="text-slate-600">Verify a receipt</span>
          <Link href="/trust" className="ml-auto font-semibold text-slate-600 hover:text-blue-800">
            Trust and methodology
          </Link>
        </nav>
        <EditorialWorkspaceHeader
          index="06"
          stage="Verify"
          eyebrow="Independent receipt verification. The signature, signer key, validity window, and payload are checked locally in your browser."
          title="Trust the proof you can verify yourself."
          description="Inspect signed oracle-assessment fields without sending the receipt back to Insight. The browser checks the signature against the fetched registry; independently confirm its keys before relying on production evidence."
          evidence={['Signed payload', 'Published key', 'Local verdict']}
          action={
            <button
              type="button"
              onClick={() => {
                setState({ status: 'loading' });
                void runCurrent();
              }}
              disabled={state.status === 'loading' || (mode === 'paste' && !pastedInput.trim())}
              className="inline-flex items-center gap-2 border border-slate-950 bg-slate-950 px-4 py-2 text-sm font-semibold text-white transition-colors hover:border-blue-700 hover:bg-blue-700 disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2"
            >
              {state.status === 'loading' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {state.status === 'loading'
                ? 'Verifying…'
                : mode === 'sample'
                  ? 'Verify again'
                  : 'Verify receipt'}
            </button>
          }
        />

        <EvidenceProcessRail
          label="Independent verification"
          items={[
            { label: 'Load the receipt', detail: 'Sample · pasted JSON' },
            { label: 'Recover the signer', detail: 'Typed data · public key' },
            { label: 'Read the verdict', detail: 'Validity · role · payload' },
          ]}
        />

        <div className="verify-console-grid grid gap-8 pt-7 xl:grid-cols-[360px_minmax(0,1fr)] xl:gap-12">
          <aside>
            <div className="mb-4 flex items-center justify-between border-b border-slate-900/15 pb-3">
              <p className="editorial-index">01 — Choose the evidence</p>
              <span className="font-mono text-[10px] text-slate-400">INPUT</span>
            </div>

            <div className="verify-input-docket border-y border-slate-900/15 bg-white/35 p-4 xl:sticky xl:top-24">
              <div
                className="verify-mode-switch"
                role="group"
                aria-label="Choose verification input"
              >
                <button
                  type="button"
                  onClick={() => selectMode('sample')}
                  aria-pressed={mode === 'sample'}
                  className={`verify-mode-option ${mode === 'sample' ? 'is-active' : ''}`}
                >
                  <span>01 / Explore</span>
                  <strong>Live sample</strong>
                  <small>Fetch a public example</small>
                </button>
                <button
                  type="button"
                  onClick={() => selectMode('paste')}
                  aria-pressed={mode === 'paste'}
                  className={`verify-mode-option ${mode === 'paste' ? 'is-active' : ''}`}
                >
                  <span>02 / Your evidence</span>
                  <strong>Paste a receipt</strong>
                  <small>Inspect your own JSON</small>
                </button>
              </div>

              <div className="verify-input-boundary">
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                <p>
                  Your pasted receipt stays in this browser. The live sample and public key registry
                  are fetched from Insight; the verification decision runs locally.
                </p>
              </div>

              {mode === 'paste' && (
                <div className="mt-5 border-t border-slate-900/10 pt-5">
                  <label
                    htmlFor="verify-receipt-json"
                    className="mb-2 block text-sm font-semibold text-slate-900"
                  >
                    Receipt JSON
                  </label>
                  <textarea
                    id="verify-receipt-json"
                    value={pastedInput}
                    onChange={(e) => setPastedInput(e.target.value)}
                    placeholder="Paste an OracleSafetyCheck or OracleSafetyRecheck receipt JSON here…"
                    spellCheck={false}
                    className="h-64 w-full resize-y border border-slate-300 bg-white p-3 font-mono text-xs text-slate-800 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-200"
                  />
                </div>
              )}
            </div>
          </aside>

          <section
            className="verify-result-ledger min-w-0"
            aria-label="Receipt verification result"
          >
            <div className="mb-4 flex items-center justify-between border-b border-slate-900/15 pb-3">
              <p className="editorial-index">02 — Read the verdict</p>
              <span className="font-mono text-[10px] text-slate-400">EVIDENCE</span>
            </div>

            {state.status === 'idle' && (
              <div className="verify-idle-panel" role="status">
                <span>Awaiting / Receipt JSON</span>
                <ShieldCheck className="h-10 w-10" aria-hidden="true" />
                <h3>Your evidence is ready for a local check.</h3>
                <p>
                  Paste a signed receipt on the left, then choose “Verify receipt” above. Its
                  contents stay in this browser.
                </p>
              </div>
            )}

            {state.status === 'loading' && (
              <div className="verify-state-panel flex flex-col items-center justify-center border-y border-slate-900/15 bg-white/35 py-20 text-center">
                <Loader2 className="w-8 h-8 text-blue-500 animate-spin mb-4" />
                <h3 className="text-base font-semibold text-slate-900 mb-1">
                  {mode === 'sample'
                    ? 'Fetching a live sample & verifying in your browser…'
                    : 'Verifying the receipt you pasted…'}
                </h3>
                <p className="text-sm text-slate-500 max-w-sm">
                  Pulling the signed receipt and the published key registry, then recovering the
                  signature locally with viem.
                </p>
              </div>
            )}

            {state.status === 'error' && (
              <div className="verify-state-panel verify-error-panel border-y border-red-200 bg-white/45 p-6">
                <div className="flex items-center gap-3 mb-3">
                  <div className="flex h-10 w-10 items-center justify-center border border-red-200 bg-red-50">
                    <XCircle className="w-5 h-5 text-red-500" />
                  </div>
                  <div>
                    <h3 className="text-base font-semibold text-slate-900">
                      {mode === 'sample' ? 'Sample unavailable' : 'Could not verify'}
                    </h3>
                    <p className="text-sm text-slate-500">
                      {mode === 'sample'
                        ? 'Could not load a live receipt to verify.'
                        : 'The receipt could not be verified.'}
                    </p>
                  </div>
                </div>
                <p className="mb-4 border-l-2 border-red-500 bg-red-50 px-4 py-3 text-sm text-red-700">
                  {state.error}
                </p>
                <p className="text-sm text-slate-600 leading-relaxed mb-4">
                  {mode === 'sample'
                    ? 'The sample signer may be unavailable on this instance. You can still paste a signed receipt or use the local verifier.'
                    : 'Check that the receipt is complete JSON and try again. You can also run the local verifier:'}
                </p>
                {mode === 'sample' && (
                  <button
                    type="button"
                    onClick={() => selectMode('paste')}
                    className="verify-error-route"
                  >
                    Verify your own receipt instead{' '}
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
                <pre className="overflow-x-auto bg-slate-900 p-4 text-xs text-slate-100">
                  <code>{`npm i verify-insight-receipt
node node_modules/verify-insight-receipt/examples/quickstart.mjs`}</code>
                </pre>
                <div className="mt-4 flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-400">
                  <a
                    className="hover:text-blue-600"
                    href="https://www.npmjs.com/package/verify-insight-receipt"
                    target="_blank"
                    rel="noreferrer"
                  >
                    npm: verify-insight-receipt
                  </a>
                  <Link
                    className="hover:text-blue-600"
                    href="/.well-known/oracle-keys.json"
                    target="_blank"
                  >
                    published attester keys
                  </Link>
                </div>
              </div>
            )}

            {result && (
              <div className="verify-result-stack space-y-6">
                {/* Verdict */}
                <div
                  className={`verify-verdict-panel border-y p-6 ${
                    verified ? 'border-emerald-300 bg-emerald-50/60' : 'border-red-300 bg-red-50/60'
                  }`}
                >
                  <div className="flex items-center gap-4">
                    <div
                      className={`flex h-12 w-12 items-center justify-center border ${
                        verified ? 'border-emerald-200 bg-emerald-100' : 'border-red-200 bg-red-100'
                      }`}
                    >
                      {verified ? (
                        <CheckCircle2 className="w-7 h-7 text-emerald-600" />
                      ) : (
                        <XCircle className="w-7 h-7 text-red-600" />
                      )}
                    </div>
                    <div>
                      <div
                        className={`text-2xl font-bold tracking-tight ${
                          verified ? 'text-emerald-700' : 'text-red-700'
                        }`}
                      >
                        {verified ? 'VERIFIED' : 'NOT VERIFIED'}
                      </div>
                      <p className="text-sm text-slate-600 mt-0.5">
                        {verified
                          ? 'Genuine signature from a key in Insight’s published registry.'
                          : (result.reason ?? 'The receipt did not pass verification.')}
                      </p>
                    </div>
                    <div className="ml-auto hidden sm:flex flex-col items-end gap-1.5">
                      <span className="inline-flex items-center gap-1.5 border-l-2 border-blue-500 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700">
                        code: {result.code}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1.5 border-l-2 px-2.5 py-1 text-xs font-semibold ${
                          KEY_STATUS_STYLES[result.keyStatus] ?? KEY_STATUS_STYLES.not_checked
                        }`}
                      >
                        key: {result.keyStatus}
                      </span>
                    </div>
                  </div>
                  <div className="verify-verdict-checks" aria-label="Verification checks">
                    <span>
                      <small>Signature</small>
                      <strong>{result.code === 'ok' ? 'Accepted' : result.code}</strong>
                    </span>
                    <span>
                      <small>Registry key</small>
                      <strong>{result.keyStatus.replaceAll('_', ' ')}</strong>
                    </span>
                    <span>
                      <small>Validity window</small>
                      <strong>{result.expired ? 'Expired' : 'Current'}</strong>
                    </span>
                  </div>
                </div>

                {/* Details */}
                <div className="verify-receipt-ledger divide-y divide-slate-900/10 border-y border-slate-900/15 bg-white/45">
                  <div className="px-5 py-3 flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-blue-600" />
                    <span className="text-sm font-semibold text-slate-900">Receipt details</span>
                  </div>
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 px-5 py-4 text-sm">
                    <Detail label="schemaVersion" value={String(result.schemaVersion)} mono />
                    <Detail
                      label="signer"
                      value={shortAddress(result.attester) ?? '—'}
                      mono
                      title={result.attester}
                    />
                    <Detail label="checkedAt" value={fmtTime(result.checkedAt)} mono />
                    <Detail label="validUntil" value={fmtTime(result.validUntil)} mono />
                    <Detail label="expired" value={result.expired ? 'yes' : 'no'} />
                    <Detail label="kind" value={result.kind} />
                    <div className="sm:col-span-2 flex justify-between gap-3">
                      <dt className="text-slate-500">uid</dt>
                      <dd
                        className="font-mono text-slate-900 truncate max-w-[320px]"
                        title={result.uid ?? ''}
                      >
                        {result.uid ?? '—'}
                      </dd>
                    </div>
                  </dl>
                  {signerRole && (
                    <div className="px-5 py-3 text-xs text-slate-500 bg-slate-50">
                      {signerRole === 'sample'
                        ? 'Signed by Insight’s dedicated SAMPLE key — this proves the crypto chain, not a real trade.'
                        : 'Signed by a production ATTESTER key.'}
                    </div>
                  )}
                </div>

                {/* Zero-trust note */}
                <div className="verify-trust-note border-l-2 border-blue-600 bg-blue-50/45 px-5 py-4 text-sm text-slate-600">
                  <p className="leading-relaxed">
                    <strong className="text-slate-900">Zero trust:</strong> the signature was
                    recovered in your browser with viem’s{' '}
                    <code className="text-slate-700">verifyTypedData</code>, against the key
                    registry published at{' '}
                    <code className="text-slate-700">/.well-known/oracle-keys.json</code>. Insight’s
                    servers only handed over the public sample and the public registry — they never
                    told you the answer. The same code ships as{' '}
                    <a
                      className="text-blue-600 hover:underline"
                      href="https://www.npmjs.com/package/verify-insight-receipt"
                      target="_blank"
                      rel="noreferrer"
                    >
                      verify-insight-receipt
                    </a>{' '}
                    so anyone can verify offline.
                  </p>
                </div>

                {/* Raw */}
                <details className="verify-raw-record border-y border-slate-900/15 bg-white/45">
                  <summary className="cursor-pointer px-5 py-3 text-sm font-semibold text-slate-900 select-none">
                    Show raw receipt &amp; verification result
                  </summary>
                  <pre className="px-5 pb-5 text-xs text-slate-700 overflow-x-auto">
                    <code>
                      {JSON.stringify({ attestation: state.attestation, result }, null, 2)}
                    </code>
                  </pre>
                </details>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

function Detail({
  label,
  value,
  mono,
  title,
}: {
  label: string;
  value: string;
  mono?: boolean;
  title?: string;
}) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-slate-500">{label}</dt>
      <dd className={`${mono ? 'font-mono' : ''} text-slate-900 truncate`} title={title}>
        {value}
      </dd>
    </div>
  );
}
