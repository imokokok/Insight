/** Legacy discovery has no verified market-to-consumer bindings. */
export const dynamic = 'force-dynamic';

export function GET(): Response {
  return Response.json({ error: 'Legacy feed discovery is retired' }, { status: 410 });
}
