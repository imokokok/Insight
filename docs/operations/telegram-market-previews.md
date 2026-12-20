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
