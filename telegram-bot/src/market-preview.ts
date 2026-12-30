import {
  readVariationalMarket,
  type VariationalQuoteSize,
} from '../../src/lib/perps/variationalMarketData.ts';
import {
  previewXyzCatalog,
  XYZ_PREVIEW_SYMBOLS,
  type XyzPreviewSymbol,
} from '../../src/lib/perps/xyzMarketCatalogPreview.ts';
import { previewRobinhoodStockQuote } from '../../src/lib/robinhood/stockQuotePreview.ts';

import {
  formatPreviewDecimal,
  marketContractLabel,
  marketSessionLabel,
} from './market-preview-format.ts';

export type MarketPreviewRequest =
  | { kind: 'xyz'; symbol: XyzPreviewSymbol }
  | { kind: 'robinhood'; symbol: string }
  | {
      kind: 'variational';
      symbol: string;
      contractType: 'perpetual' | 'swap';
      size: VariationalQuoteSize;
    };

export function isMarketPreview(raw: string) {
  return /^(xyz-catalog|robinhood-stock|variational)(?:\s|$)/i.test(raw.trim());
}

export function parseMarketPreview(raw: string): MarketPreviewRequest | null {
  const [kind, rawSymbol, ...extra] = raw.trim().split(/\s+/);
  const symbol = rawSymbol?.toUpperCase();
  if (kind?.toLowerCase() === 'variational') {
    const [rawContractType, rawSize] = extra;
    const contractType = rawContractType?.toLowerCase();
    const size = rawSize?.toLowerCase();
    if (
      !symbol ||
      !/^[A-Z0-9][A-Z0-9._:-]{0,39}$/.test(symbol) ||
      extra.length !== 2 ||
      (contractType !== 'perpetual' && contractType !== 'swap') ||
      !size ||
      !['base', 'size_1k', 'size_100k', 'size_1m'].includes(size)
    )
      return null;
    return { kind: 'variational', symbol, contractType, size: size as VariationalQuoteSize };
  }
  if (!symbol || extra.length) return null;
  if (
    kind?.toLowerCase() === 'xyz-catalog' &&
    (XYZ_PREVIEW_SYMBOLS as readonly string[]).includes(symbol)
  ) {
    return { kind: 'xyz', symbol: symbol as XyzPreviewSymbol };
  }
  if (kind?.toLowerCase() === 'robinhood-stock' && /^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(symbol)) {
    return { kind: 'robinhood', symbol };
  }
  return null;
}

export async function marketPreviewMessage(
  request: MarketPreviewRequest,
  locale: 'en' | 'zh',
  fetcher: typeof fetch = fetch
) {
  if (request.kind === 'variational') {
    // This is a preview age limit for the provider's indicative quote.
    const result = await readVariationalMarket(
      request.symbol,
      request.contractType,
      request.size,
      600,
      fetcher
    );
    return locale === 'zh'
      ? [
          `Variational · ${result.ticker} · ${marketContractLabel(result.contractType, locale)}`,
          `参考报价（${result.quote.size}）：买 ${result.quote.bid} / 卖 ${result.quote.ask} USDC`,
          `报价更新时间：${result.quote.updatedAt}，距今约 ${Math.round(result.quote.ageSeconds)} 秒`,
          '仅为发行平台的指示性报价，不保证成交，也不提供风险评级。',
        ].join('\n')
      : [
          `Variational · ${result.ticker} · ${marketContractLabel(result.contractType, locale)}`,
          `Indicative quote (${result.quote.size}): bid ${result.quote.bid} / ask ${result.quote.ask} USDC`,
          `Quote updated: ${result.quote.updatedAt}, about ${Math.round(result.quote.ageSeconds)} seconds ago`,
          'Venue-reported indicative quote. Execution and risk rating are unavailable.',
        ].join('\n');
  }
  if (request.kind === 'xyz') {
    const result = await previewXyzCatalog([request.symbol], fetcher);
    const market = result.markets[0]!;
    if (market.status === 'not-listed') {
      return locale === 'zh'
        ? `xyz ${request.symbol} 未出现在当前目录。`
        : `xyz ${request.symbol} is absent from the current catalog.`;
    }
    return locale === 'zh'
      ? [
          `xyz ${market.symbol} · ${market.status === 'listed' ? '已挂牌' : '已下架'}`,
          `场内标记价：${formatPreviewDecimal(String(market.markPrice), 8)}，场内预言机价：${formatPreviewDecimal(String(market.venueOraclePrice), 8)}`,
          `24h 名义成交额：${formatPreviewDecimal(String(market.volume24hUsd), 2)}，未平仓数量：${formatPreviewDecimal(String(market.openInterestBase), 4)}`,
          `读取时间：${result.retrievedAt}`,
          ...(result.cashSession
            ? [
                `NYSE 常规时段：${marketSessionLabel(result.cashSession.status, locale)}，最近计划收盘：${result.cashSession.lastScheduledClose ?? '未知'}`,
              ]
            : []),
          '以上为场内报告值，尚未独立核验，不提供风险评级。',
        ].join('\n')
      : [
          `xyz ${market.symbol} · ${market.status}`,
          `Venue mark: ${formatPreviewDecimal(String(market.markPrice), 8)}, venue oracle: ${formatPreviewDecimal(String(market.venueOraclePrice), 8)}`,
          `24h notional volume: ${formatPreviewDecimal(String(market.volume24hUsd), 2)}, open interest (base): ${formatPreviewDecimal(String(market.openInterestBase), 4)}`,
          `Retrieved: ${result.retrievedAt}`,
          ...(result.cashSession
            ? [
                `NYSE core session: ${marketSessionLabel(result.cashSession.status, locale)}, last scheduled close: ${result.cashSession.lastScheduledClose ?? 'unknown'}`,
              ]
            : []),
          'Venue-reported data. Independent confirmation and risk rating are unavailable.',
        ].join('\n');
  }
  const result = await previewRobinhoodStockQuote(request.symbol, fetcher);
  return locale === 'zh'
    ? [
        `Robinhood · ${result.symbol}`,
        `每代币报价估算：买价 ${formatPreviewDecimal(String(result.tokenBidUsd), 8)} / 卖价 ${formatPreviewDecimal(String(result.tokenAskUsd), 8)} USD`,
        `当前乘数：${formatPreviewDecimal(String(result.multiplier), 8)}，停牌标记：${result.isTradingHalt ? '是' : '否'}`,
        `发行方生成时间：${result.generatedAt}`,
        '发行方报告值，尚未独立核验，不提供风险评级。',
      ].join('\n')
    : [
        `Robinhood · ${result.symbol}`,
        `Estimated per-token bid: ${formatPreviewDecimal(String(result.tokenBidUsd), 8)} / ask: ${formatPreviewDecimal(String(result.tokenAskUsd), 8)} USD`,
        `Current multiplier: ${formatPreviewDecimal(String(result.multiplier), 8)}, halt flag: ${result.isTradingHalt}`,
        `Issuer generation time: ${result.generatedAt}`,
        'Issuer-reported data. Independent confirmation and risk rating are unavailable.',
      ].join('\n');
}
