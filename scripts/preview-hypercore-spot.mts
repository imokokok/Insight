import {
  HYPERCORE_SPOT_CANDIDATES,
  type HypercoreSpotCandidate,
} from '../src/lib/hypercore/hypercoreMarketData.ts';
import { previewHypercoreSpotDepth } from '../src/lib/hypercore/hypercoreSpotDepth.ts';

const usage =
  'Usage: node --import tsx scripts/preview-hypercore-spot.mts <HYPE|UBTC|USOL|UETH> <buy|sell> <base-size>';
const [asset, side, sizeText, ...extra] = process.argv.slice(2);
if (asset === '--help') {
  console.log(usage);
} else if (
  !asset ||
  !(HYPERCORE_SPOT_CANDIDATES as readonly string[]).includes(asset) ||
  (side !== 'buy' && side !== 'sell') ||
  !sizeText ||
  !/^\d+(?:\.\d+)?$/.test(sizeText) ||
  !Number.isFinite(Number(sizeText)) ||
  Number(sizeText) <= 0 ||
  extra.length
) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    const result = await previewHypercoreSpotDepth(
      asset as HypercoreSpotCandidate,
      side,
      Number(sizeText)
    );
    console.log(
      JSON.stringify({ kind: 'visible-book-estimate', feesIncluded: false, ...result }, null, 2)
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'HyperCore preview failed');
    process.exitCode = 1;
  }
}
