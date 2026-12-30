export type UpstreamErrorService = 'INSIGHT' | 'INSIGHT_MCP' | 'KEY_REGISTRY';

export class UpstreamTransportError extends Error {
  readonly service: UpstreamErrorService;

  constructor(service: UpstreamErrorService) {
    super(`${service}_FETCH_FAILED`);
    this.name = 'UpstreamTransportError';
    this.service = service;
  }
}

export class UpstreamHttpError extends Error {
  readonly service: UpstreamErrorService;
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(service: UpstreamErrorService, status: number, retryAfterSeconds?: number) {
    super(`${service}_HTTP_${status}`);
    this.name = 'UpstreamHttpError';
    this.service = service;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function retryAfterSeconds(response: Response): number | undefined {
  const value = response.headers.get('retry-after')?.trim();
  if (!value) return undefined;

  if (/^\d{1,6}$/.test(value)) {
    const seconds = Number(value);
    return seconds > 0 ? Math.min(seconds, 86_400) : undefined;
  }

  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  const seconds = Math.ceil((timestamp - Date.now()) / 1_000);
  return seconds > 0 ? Math.min(seconds, 86_400) : undefined;
}

export function upstreamHttpError(
  response: Response,
  service: UpstreamErrorService = 'INSIGHT'
): UpstreamHttpError {
  return new UpstreamHttpError(service, response.status, retryAfterSeconds(response));
}

export function upstreamTransportError(service: UpstreamErrorService): UpstreamTransportError {
  return new UpstreamTransportError(service);
}
