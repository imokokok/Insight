import { createClient, type Client } from '@libsql/client/web';

export interface ApiKeyUsageTursoEnvironment {
  TURSO_OPS_DATABASE_URL?: string;
  TURSO_OPS_AUTH_TOKEN?: string;
  TURSO_PRICE_DATABASE_URL?: string;
  TURSO_PRICE_AUTH_TOKEN?: string;
}

export interface ApiKeyUsageTursoConfig {
  url: string;
  authToken: string;
}

export function readApiKeyUsageTursoConfig(
  env: ApiKeyUsageTursoEnvironment = process.env as ApiKeyUsageTursoEnvironment
): ApiKeyUsageTursoConfig {
  const url = (env.TURSO_OPS_DATABASE_URL ?? env.TURSO_PRICE_DATABASE_URL)?.trim();
  const authToken = (env.TURSO_OPS_AUTH_TOKEN ?? env.TURSO_PRICE_AUTH_TOKEN)?.trim();
  if (!url || !/^(libsql|https):\/\//.test(url)) {
    throw new Error('Missing or invalid TURSO_OPS_DATABASE_URL (or TURSO_PRICE_DATABASE_URL)');
  }
  if (!authToken) throw new Error('Missing TURSO_OPS_AUTH_TOKEN (or TURSO_PRICE_AUTH_TOKEN)');
  return { url, authToken };
}

export function createApiKeyUsageTursoClient(
  env: ApiKeyUsageTursoEnvironment = process.env as ApiKeyUsageTursoEnvironment
): Client {
  const { url, authToken } = readApiKeyUsageTursoConfig(env);
  return createClient({ url, authToken, concurrency: 4 });
}
