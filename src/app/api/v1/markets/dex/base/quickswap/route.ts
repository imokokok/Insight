import { createOptionsHandler } from '@/lib/api/handler';

export const OPTIONS = createOptionsHandler();

export function GET(): Response {
  return Response.json({ error: 'QuickSwap market feed is retired' }, { status: 410 });
}
