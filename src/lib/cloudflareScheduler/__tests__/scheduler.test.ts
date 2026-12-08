import {
  dispatchWorkflow,
  routeWorkflows,
  scheduled,
  STAGING_REF,
  STAGING_WORKFLOW,
} from '../../../../workers/insight-scheduler/src/scheduler';

describe('Insight scheduler routing', () => {
  it('routes each UTC collect slot only to the Staging workflow', () => {
    expect(routeWorkflows('*/30 * * * *', Date.parse('2026-12-07T10:30:00.000Z'))).toEqual([
      STAGING_WORKFLOW,
    ]);
  });

  it('rejects non-slot timestamps and every other Cron Trigger', () => {
    expect(() => routeWorkflows('*/30 * * * *', Date.parse('2026-12-07T10:15:00Z'))).toThrow(
      'non-slot scheduledTime'
    );
    expect(() => routeWorkflows('7 * * * *', Date.parse('2026-12-07T10:07:00Z'))).toThrow(
      'Unrecognized Cron Trigger'
    );
  });
});

describe('GitHub workflow dispatch', () => {
  it('sends scheduled_for derived from the deterministic timestamp', async () => {
    const fetcher = jest.fn(async () => new Response(null, { status: 204 }));
    await dispatchWorkflow(
      {
        GITHUB_REPOSITORY: 'imokokok/Insight',
        GITHUB_REF: STAGING_REF,
        GITHUB_TOKEN: 'test-token',
      },
      STAGING_WORKFLOW,
      '2026-12-07T10:30:00.000Z',
      fetcher
    );

    expect(fetcher).toHaveBeenCalledWith(
      `https://api.github.com/repos/imokokok/Insight/actions/workflows/${STAGING_WORKFLOW}/dispatches`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          ref: STAGING_REF,
          inputs: {
            scheduled_for: '2026-12-07T10:30:00.000Z',
            staging_validation: 'true',
            turso_only_manual_validation: 'true',
          },
        }),
      })
    );
  });

  it('logs planned workflows without dispatching in dry-run mode', async () => {
    const logger = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(
      scheduled(
        { cron: '*/30 * * * *', scheduledTime: Date.parse('2026-12-07T10:30:00Z') },
        {
          GITHUB_REPOSITORY: 'imokokok/Insight',
          GITHUB_REF: STAGING_REF,
          SCHEDULER_MODE: 'dry-run',
        }
      )
    ).resolves.toBeUndefined();
    expect(logger).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'scheduler_dry_run',
        cron: '*/30 * * * *',
        scheduled_for: '2026-12-07T10:30:00.000Z',
        workflows: [STAGING_WORKFLOW],
      })
    );
    logger.mockRestore();
  });

  it('does not accept a missing token in dispatch mode', async () => {
    await expect(
      dispatchWorkflow(
        { GITHUB_REPOSITORY: 'imokokok/Insight' },
        STAGING_WORKFLOW,
        '2026-12-07T10:30:00Z'
      )
    ).rejects.toThrow('GITHUB_TOKEN is required');
  });

  it('rejects a dispatch when GitHub does not return 204', async () => {
    const fetcher = jest.fn(async () => new Response(null, { status: 403 }));
    await expect(
      dispatchWorkflow(
        {
          GITHUB_REPOSITORY: 'imokokok/Insight',
          GITHUB_REF: STAGING_REF,
          GITHUB_TOKEN: 'test-token',
        },
        STAGING_WORKFLOW,
        '2026-12-07T10:30:00Z',
        fetcher
      )
    ).rejects.toThrow('HTTP 403');
  });

  it('rejects every target except the Staging snapshot workflow and default ref', async () => {
    const env = {
      GITHUB_REPOSITORY: 'imokokok/Insight',
      GITHUB_REF: STAGING_REF,
      GITHUB_TOKEN: 'test-token',
    };
    await expect(dispatchWorkflow(env, 'collect.yml', '2026-12-07T10:30:00Z')).rejects.toThrow(
      'restricted to snapshot-collect.yml'
    );
    await expect(
      dispatchWorkflow(
        { ...env, GITHUB_REF: 'wt/feat-p1-collect-scheduler' },
        STAGING_WORKFLOW,
        '2026-12-07T10:30:00Z'
      )
    ).rejects.toThrow('restricted to the default main ref');
  });
});
