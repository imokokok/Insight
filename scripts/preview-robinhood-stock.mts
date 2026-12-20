import { previewRobinhoodStockQuote } from '../src/lib/robinhood/stockQuotePreview.ts';

const usage = 'Usage: node --import tsx scripts/preview-robinhood-stock.mts <SYMBOL>';
const [symbol, ...extra] = process.argv.slice(2);
if (symbol === '--help') {
  console.log(usage);
} else if (!symbol || !/^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(symbol) || extra.length) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    const result = await previewRobinhoodStockQuote(symbol);
    console.log(
      JSON.stringify(
        { kind: 'issuer-reported-preview', independentBenchmark: false, ...result },
        null,
        2
      )
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Robinhood preview failed');
    process.exitCode = 1;
  }
}
