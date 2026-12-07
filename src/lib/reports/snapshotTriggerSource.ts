export type SnapshotTriggerSource = 'github_actions' | 'manual';

export function resolveSnapshotTriggerSource(
  configuredSource: string | undefined,
  eventName: string | undefined,
  dispatchId: string | undefined
): SnapshotTriggerSource {
  if (configuredSource === 'manual') return 'manual';
  if (configuredSource === 'github_actions') return 'github_actions';
  if (configuredSource !== undefined && configuredSource !== '') {
    throw new Error('SNAPSHOT_TRIGGER_SOURCE must be manual or github_actions');
  }
  if (eventName === 'workflow_dispatch' && !dispatchId) return 'manual';
  return 'github_actions';
}
