# Telegram market previews

The existing `/market` command includes read-only previews for the following markets.

| Command                                          | Output                                                                                                                                                                           |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/market hypercore-spot HYPE buy 1`              | Visible order-book coverage, estimated quote amount, average price and price impact. Use `sell` for bids. Supported assets are HYPE, UBTC, USOL and UETH.                        |
| `/market xyz-catalog SP500`                      | Venue-reported listing and market figures for SP500, XYZ100, GOLD, SILVER, CL and BRENTOIL. Index previews include the scheduled NYSE core session and last scheduled close.     |
| `/market robinhood-stock AAPL`                   | Issuer-reported bid and ask adjusted by the current token multiplier, with the issuer halt flag and generation time.                                                             |
| `/market variational BTC-PERP perpetual size_1k` | Size-specific indicative quote and update time. Use `swap` for swap contracts and one of `base`, `size_1k`, `size_100k` or `size_1m`. Quotes older than 600 seconds are omitted. |

These previews do not submit orders or produce a risk rating. Book estimates exclude fees and cannot guarantee execution. Venue and issuer prices are not independently confirmed by these previews. The scheduled close does not establish when a quote was published.

The local preview scripts are `scripts/preview-hypercore-spot.mts`, `scripts/preview-xyz-markets.mts` and `scripts/preview-robinhood-stock.mts`. Run them with Node 22 and `node --import tsx <script> --help` for arguments.

Production deployment is controlled by the [Production deploy workflow](https://github.com/imokokok/Insight/actions/workflows/deploy-production.yml). Confirm the merged SHA and workflow results before treating a preview as live.

## Verified production release

On 2026-12-21 (Asia/Shanghai), [PR #1159](https://github.com/imokokok/Insight/pull/1159) was verified on `main` at `7b74285815f459b42f470a39420e65cba36df4c9`.

[Production deploy run 50651763248](https://github.com/imokokok/Insight/actions/runs/50651763248) completed successfully, including the Telegram Worker deployment and live smoke checks. The public release endpoint returned the same SHA and the ping endpoint reported `live`.

The release adds informational previews only. Independent benchmarks, commercial data permissions and market-specific policies remain prerequisites for expanding formal risk assessments.
