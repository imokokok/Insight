import { createOptionsHandler } from '@/lib/api/handler';
import { createHourlySnapshotsRoute } from '@/lib/api/services/snapshotHistoryRoute';

export const OPTIONS = createOptionsHandler();
export const GET = createHourlySnapshotsRoute();
