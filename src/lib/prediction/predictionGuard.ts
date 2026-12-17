import {
  assessPolymarketGuard,
  PolymarketGuardInputSchema,
  type PolymarketGuardInput,
  type PolymarketGuardResult,
} from './polymarketGuard';

export const PredictionGuardInputSchema = PolymarketGuardInputSchema;
export type PredictionGuardInput = PolymarketGuardInput;
export type PredictionGuardResult = PolymarketGuardResult;

export async function assessPredictionGuard(
  input: PredictionGuardInput
): Promise<PredictionGuardResult> {
  return assessPolymarketGuard(input);
}
