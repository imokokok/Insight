export type TelegramAccountStatus = {
  linked: boolean;
  ready?: boolean;
  balance?: number;
  frozen?: number;
  scenarioAssessmentCostCredits: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseTelegramAccountStatus(response: unknown): TelegramAccountStatus {
  if (!isRecord(response) || response.success !== true || typeof response.linked !== 'boolean') {
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  }
  const cost = response.scenarioAssessmentCostCredits;
  if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost <= 0) {
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  }
  const ready = typeof response.ready === 'boolean' ? { ready: response.ready } : {};
  if (!response.linked) {
    return { linked: false, ...ready, scenarioAssessmentCostCredits: cost };
  }
  const { balance, frozen } = response;
  if (
    typeof balance !== 'number' ||
    !Number.isSafeInteger(balance) ||
    balance < 0 ||
    typeof frozen !== 'number' ||
    !Number.isSafeInteger(frozen) ||
    frozen < 0 ||
    frozen > balance
  ) {
    throw new Error('TELEGRAM_ACCOUNT_SERVICE_UNAVAILABLE');
  }
  return { linked: true, ...ready, balance, frozen, scenarioAssessmentCostCredits: cost };
}
