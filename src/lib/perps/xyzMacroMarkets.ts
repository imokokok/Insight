/**
 * xyz HIP-3 index and commodity markets admitted to the Telegram perps flow.
 * They are evaluated through the evidence-bound candidate adapter, not the
 * HIP-3 deployer-oracle guard: each one requires a fresh independent public
 * benchmark and, for commodities, a dated exchange holiday calendar.
 */
export const XYZ_MACRO_ASSETS = ['SP500', 'XYZ100', 'GOLD', 'SILVER', 'CL', 'BRENTOIL'] as const;

export type XyzMacroAsset = (typeof XYZ_MACRO_ASSETS)[number];

export function isXyzMacroAsset(value: string): value is XyzMacroAsset {
  return (XYZ_MACRO_ASSETS as readonly string[]).includes(value);
}
