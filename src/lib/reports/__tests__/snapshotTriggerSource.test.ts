import { resolveSnapshotTriggerSource } from '../snapshotTriggerSource';

describe('resolveSnapshotTriggerSource', () => {
  it('honors the explicit Cloudflare scheduled workflow source without a ledger id', () => {
    expect(resolveSnapshotTriggerSource('github_actions', 'workflow_dispatch', undefined)).toBe(
      'github_actions'
    );
  });

  it('keeps an explicit human manual source', () => {
    expect(resolveSnapshotTriggerSource('manual', 'workflow_dispatch', undefined)).toBe('manual');
  });

  it('treats legacy direct workflow_dispatch runs as manual', () => {
    expect(resolveSnapshotTriggerSource(undefined, 'workflow_dispatch', undefined)).toBe('manual');
  });

  it('treats legacy ledger-dispatched runs as GitHub Actions', () => {
    expect(resolveSnapshotTriggerSource(undefined, 'workflow_dispatch', 'dispatch-id')).toBe(
      'github_actions'
    );
  });

  it('rejects unknown environment values', () => {
    expect(() => resolveSnapshotTriggerSource('unknown', 'workflow_dispatch', undefined)).toThrow(
      'SNAPSHOT_TRIGGER_SOURCE must be manual or github_actions'
    );
  });
});
