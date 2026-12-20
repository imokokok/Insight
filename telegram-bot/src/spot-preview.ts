import {
  HYPERCORE_SPOT_CANDIDATES,
  type HypercoreSpotCandidate,
} from '../../src/lib/hypercore/hypercoreMarketData.ts';
import {
  previewHypercoreSpotDepth,
  type SpotDepthSide,
} from '../../src/lib/hypercore/hypercoreSpotDepth.ts';

export type HypercoreSpotPreviewArgs = {
  asset: HypercoreSpotCandidate;
  side: SpotDepthSide;
  size: number;
};

export function isHypercoreSpotPreview(raw: string): boolean {
  return /^hypercore-spot(?:\s|$)/i.test(raw.trim());
}

export function parseHypercoreSpotPreview(raw: string): HypercoreSpotPreviewArgs | null {
  const [venue, rawAsset, rawSide, sizeText, ...extra] = raw.trim().split(/\s+/);
  const asset = rawAsset?.toUpperCase();
  const side = rawSide?.toLowerCase();
  if (
    venue?.toLowerCase() !== 'hypercore-spot' ||
    !asset ||
    !(HYPERCORE_SPOT_CANDIDATES as readonly string[]).includes(asset) ||
    (side !== 'buy' && side !== 'sell') ||
    !sizeText ||
    !/^\d+(?:\.\d+)?$/.test(sizeText) ||
    !Number.isFinite(Number(sizeText)) ||
    Number(sizeText) <= 0 ||
    extra.length
  )
    return null;
  return { asset: asset as HypercoreSpotCandidate, side, size: Number(sizeText) };
}

type Preview = Awaited<ReturnType<typeof previewHypercoreSpotDepth>>;

export function formatHypercoreSpotPreview(result: Preview, locale: 'en' | 'zh'): string {
  const number = (value: number) => value.toLocaleString('en-US', { maximumSignificantDigits: 10 });
  const average = result.averagePrice === null ? '—' : number(result.averagePrice);
  const impact = result.impactBps === null ? '—' : number(result.impactBps);
  if (locale === 'zh') {
    return [
      `HyperCore 现货 · ${result.baseTokenName}/${result.quoteTokenName}`,
      `方向：${result.side === 'buy' ? '买入' : '卖出'}，请求数量：${number(result.requestedBase)}`,
      `可见盘口覆盖：${number(result.filledBase)}，未覆盖：${number(result.unfilledBase)}`,
      `覆盖部分估算金额：${number(result.quoteAmount)} ${result.quoteTokenName}`,
      `估算均价：${average}，较最优价影响：${impact} bps`,
      `盘口时间：${result.observedAt}`,
      '仅为可见盘口快照估算，未计手续费，不保证成交，也不提供风险评级。',
    ].join('\n');
  }
  return [
    `HyperCore spot · ${result.baseTokenName}/${result.quoteTokenName}`,
    `Side: ${result.side}, requested: ${number(result.requestedBase)}`,
    `Visible coverage: ${number(result.filledBase)}, uncovered: ${number(result.unfilledBase)}`,
    `Estimated amount for covered size: ${number(result.quoteAmount)} ${result.quoteTokenName}`,
    `Average price: ${average}, impact vs best: ${impact} bps`,
    `Book time: ${result.observedAt}`,
    'Visible-book estimate only. Fees are excluded. Execution and risk rating are not provided.',
  ].join('\n');
}

export async function hypercoreSpotPreviewMessage(
  args: HypercoreSpotPreviewArgs,
  locale: 'en' | 'zh',
  fetcher: typeof fetch = fetch
) {
  const result = await previewHypercoreSpotDepth(args.asset, args.side, args.size, fetcher);
  return formatHypercoreSpotPreview(result, locale);
}
