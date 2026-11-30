import { DeferredHomeLiveDashboard } from '@/components/home/DeferredHomeLiveDashboard';
import { HomeLiveDashboardFallback } from '@/components/home/HomeDashboardShell';
import { createEmptyDashboardData } from '@/lib/home/dashboardData';

/**
 * Server Component responsible for shipping a static dashboard shell.
 *
 * The client hydrates this shell from the separately cached dashboard endpoint.
 * Keeping live oracle work out of the public page means crawlers and ISR
 * regeneration cannot fan out to upstream price providers.
 */
export function DashboardDataFetcher() {
  return (
    <DeferredHomeLiveDashboard
      initialData={createEmptyDashboardData()}
      fallback={<HomeLiveDashboardFallback />}
    />
  );
}
