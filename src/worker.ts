import { env } from 'cloudflare:workers';

import { installFeedRegistryWorkerBindingResolver } from '@/lib/d1/feedRegistry';

installFeedRegistryWorkerBindingResolver(() => env.INSIGHT_TIMESERIES);

export { default } from 'vinext/server/fetch-handler';
export * from 'vinext/server/fetch-handler';
export { RateLimitDurableObject } from '@/lib/cloudflare/rateLimitDurableObject';
