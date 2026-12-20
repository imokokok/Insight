import {
  previewXyzCatalog,
  XYZ_PREVIEW_SYMBOLS,
  type XyzPreviewSymbol,
} from '../src/lib/perps/xyzMarketCatalogPreview.ts';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log(
    'Usage: node --import tsx scripts/preview-xyz-markets.mts [SP500 XYZ100 GOLD SILVER CL BRENTOIL]'
  );
} else if (args.some((s) => !(XYZ_PREVIEW_SYMBOLS as readonly string[]).includes(s))) {
  console.error('Unknown xyz symbol. Use --help for supported symbols.');
  process.exitCode = 1;
} else {
  try {
    const symbols = args.length ? (args as XyzPreviewSymbol[]) : XYZ_PREVIEW_SYMBOLS;
    console.log(JSON.stringify(await previewXyzCatalog(symbols), null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'xyz catalog preview failed');
    process.exitCode = 1;
  }
}
