import {
  assessmentEvidenceBinding,
  assessmentFailureCode,
  assessmentFailureDiagnostics,
  assessmentFailureStage,
  assessmentSourceDiagnostics,
  safeDiagnosticText,
} from '../assessment-failure.ts';

function errorWith(message: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), extra);
}

describe('safeDiagnosticText', () => {
  it('redacts URLs, bearer tokens and key/value secrets', () => {
    expect(safeDiagnosticText('GET https://api.example.com/v1/x failed')).toBe('GET [url] failed');
    // Both the header value and the bearer token get masked (key/value rule
    // also matches the "Authorization: Bearer" prefix).
    expect(safeDiagnosticText('Authorization: Bearer abc.def')).toBe(
      'Authorization=[redacted] [redacted]'
    );
    expect(safeDiagnosticText('api_key=sk-12345 rejected')).toBe('api_key=[redacted] rejected');
    expect(safeDiagnosticText('eyJhbGciOi.Jxyz.sig')).toBe('[token]');
  });

  it('redacts bare secret prose, addresses and JWTs without separators', () => {
    expect(safeDiagnosticText('secret hunter2 was rejected')).toBe(
      'secret=[redacted] was rejected'
    );
    expect(safeDiagnosticText('pool 0xAbCdEf0123456789AbCdEf0123456789AbCdEf01 unavailable')).toBe(
      'pool [address] unavailable'
    );
    expect(safeDiagnosticText('jwt eyJaaa.bbb.ccc rejected')).toBe('jwt [token] rejected');
  });

  it('collapses whitespace, truncates to 240 chars, and drops empty results', () => {
    expect(safeDiagnosticText('a\n  b\tc')).toBe('a b c');
    const long = `x${'y'.repeat(300)}`;
    expect(safeDiagnosticText(long)).toHaveLength(240);
    expect(safeDiagnosticText('')).toBeUndefined();
    expect(safeDiagnosticText(undefined)).toBeUndefined();
    expect(safeDiagnosticText(42)).toBeUndefined();
    // All-redacted input collapses to nothing meaningful.
    expect(safeDiagnosticText('secret hunter2')).toBe('secret=[redacted]');
  });
});

describe('assessmentFailureCode', () => {
  it('passes through bounded SCENARIO_* error messages', () => {
    expect(assessmentFailureCode(errorWith('SCENARIO_EVIDENCE_REPLAY_FAILED'))).toBe(
      'SCENARIO_EVIDENCE_REPLAY_FAILED'
    );
  });

  it('rejects unbounded lookalike messages', () => {
    expect(assessmentFailureCode(errorWith('SCENARIO_EVIDENCE_REPLAY_FAILED: boom'))).not.toBe(
      'SCENARIO_EVIDENCE_REPLAY_FAILED'
    );
    expect(assessmentFailureCode(errorWith('scenario_source_unavailable'))).toBe(
      'SCENARIO_ASSESSMENT_FAILED'
    );
  });

  it('maps consensus-price failures to SCENARIO_SOURCE_UNAVAILABLE', () => {
    expect(
      assessmentFailureCode(
        errorWith('upstream down', { details: { component: 'consensus-price-service' } })
      )
    ).toBe('SCENARIO_SOURCE_UNAVAILABLE');
    expect(
      assessmentFailureCode(
        errorWith('upstream down', { details: { operation: 'getConsensusPrice' } })
      )
    ).toBe('SCENARIO_SOURCE_UNAVAILABLE');
  });

  it('keeps unknown failures distinct from source outages', () => {
    expect(assessmentFailureCode(errorWith('TypeError: x is not a function'))).toBe(
      'SCENARIO_ASSESSMENT_FAILED'
    );
    expect(assessmentFailureCode('not an error')).toBe('SCENARIO_ASSESSMENT_FAILED');
    expect(assessmentFailureCode(null)).toBe('SCENARIO_ASSESSMENT_FAILED');
  });
});

describe('assessmentFailureStage', () => {
  it('routes attestation-class failures to the attestation stage', () => {
    for (const message of [
      'ATTESTATION signer mismatch',
      'SIGNATURE invalid',
      'TRUST root stale',
    ]) {
      expect(assessmentFailureStage(errorWith(message))).toBe('attestation');
    }
  });

  it('routes consensus-price failures to the oracle_consensus stage', () => {
    expect(
      assessmentFailureStage(
        errorWith('down', { details: { component: 'consensus-price-service' } })
      )
    ).toBe('oracle_consensus');
  });

  it('defaults everything else to scenario_evaluation', () => {
    expect(assessmentFailureStage(errorWith('SCENARIO_EVIDENCE_REPLAY_FAILED'))).toBe(
      'scenario_evaluation'
    );
    expect(assessmentFailureStage(42)).toBe('scenario_evaluation');
  });
});

describe('assessmentFailureDiagnostics', () => {
  it('maps bounded diagnostic fields with redacted cause text', () => {
    const diagnostics = assessmentFailureDiagnostics(
      errorWith('upstream rejected us', {
        code: 'BASE_RPC_RATE_LIMITED',
        details: { component: 'consensus-price-service', operation: 'getConsensusPrice' },
        cause: errorWith('429 at https://rpc.example.com/x?api_key=sk-9'),
      })
    );
    expect(diagnostics).toMatchObject({
      errorCode: 'BASE_RPC_RATE_LIMITED',
      component: 'consensus-price-service',
      operation: 'getConsensusPrice',
    });
    expect(diagnostics.causeSummary).toBe('429 at [url]');
    expect(diagnostics.causeSummary).not.toContain('sk-9');
    expect(diagnostics.causeName).toBe('Error');
  });

  it('omits absent fields instead of emitting empty strings', () => {
    expect(assessmentFailureDiagnostics(errorWith('plain'))).toEqual({ errorName: 'Error' });
  });

  it('stays bounded for non-Error throws', () => {
    expect(assessmentFailureDiagnostics('boom')).toEqual({ errorType: 'string' });
    expect(assessmentFailureDiagnostics(undefined)).toEqual({ errorType: 'undefined' });
  });
});

describe('assessmentEvidenceBinding and assessmentSourceDiagnostics', () => {
  it('passes a well-formed binding through untouched', () => {
    const binding = {
      marketId: 'aave-v3-base',
      sourceDiagnostics: ['BASE_RPC_RATE_LIMITED_RETRY'],
    };
    const error = errorWith('binding failed', { evidenceBinding: binding });
    expect(assessmentEvidenceBinding(error)).toEqual(binding);
    expect(assessmentSourceDiagnostics(error)).toEqual(['BASE_RPC_RATE_LIMITED_RETRY']);
  });

  it('filters non-code source diagnostics and rejects malformed bindings', () => {
    const error = errorWith('binding failed', {
      evidenceBinding: { sourceDiagnostics: ['GOOD_CODE', 'bad-code', 42, null] },
    });
    expect(assessmentSourceDiagnostics(error)).toEqual(['GOOD_CODE']);
    expect(
      assessmentSourceDiagnostics(errorWith('x', { evidenceBinding: 'nope' }))
    ).toBeUndefined();
    expect(assessmentSourceDiagnostics(errorWith('x'))).toBeUndefined();
    expect(assessmentEvidenceBinding(errorWith('x'))).toBeUndefined();
    expect(assessmentEvidenceBinding('x')).toBeUndefined();
  });
});
