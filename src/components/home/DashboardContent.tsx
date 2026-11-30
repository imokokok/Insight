import type { ServerDashboardData } from '@/lib/home/dashboardData';

import { DashboardShell } from './HomeDashboardShell';
import { HomeLiveDashboard } from './HomeLiveDashboard';

export default function DashboardContent({ initialData }: { initialData: ServerDashboardData }) {
  return <DashboardShell liveDashboard={<HomeLiveDashboard initialData={initialData} />} />;
}
