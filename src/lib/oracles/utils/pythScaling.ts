const MIN_PYTH_EXPONENT = -30;
const MAX_PYTH_EXPONENT = 30;

/** Convert an integer Pyth value using its signed base-10 exponent. */
export function scalePythValue(value: bigint, exponent: number): number {
  if (!Number.isInteger(exponent) || exponent < MIN_PYTH_EXPONENT || exponent > MAX_PYTH_EXPONENT) {
    throw new Error(`Invalid Pyth exponent: ${exponent}`);
  }
  const scaled = Number(`${value.toString()}e${exponent}`);
  if (!Number.isFinite(scaled)) throw new Error('Pyth scaled value is not finite');
  return scaled;
}
