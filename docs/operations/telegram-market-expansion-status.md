# Telegram 市场扩展交付状态

核对时间为 2026-12-19，Asia/Shanghai。

## 已部署的市场数据

- 借贷数据读取覆盖 Jupiter Lend Earn、Jupiter Borrow、Morpho Blue 和 HyperCore 原生储备。
- DEX 数据读取覆盖 Ethereum、Arbitrum、Base 的 Uniswap V3，BNB Chain 的 PancakeSwap V3，以及 Robinhood Chain 的四组 Uniswap V3 候选池。
- HyperCore Spot 支持按资产名称解析 HYPE、UBTC、USOL、UETH 的当前索引。
- 永续数据读取覆盖 Lighter、Variational，以及 Hyperliquid、Aster 和 xyz 的新增候选市场。
- xyz 指数和商品行情附有基准交易时段。美国现金市场日历覆盖 2026–2028 年。商品缺少指定日期日历时，实际时段保持未知。

## Jupiter 实际调用

使用本地已配置的服务端密钥请求 Jupiter Borrow 主市场，HTTP 返回 200。该次响应包含 89 个 vault，已部署的解析器成功处理 89 个。样例为 WSOL/USDC。此次实测使用本地网络代理，数量会随市场目录变化。

## 部署与范围

市场数据模块已随 [PR #1084](https://github.com/imokokok/Insight/pull/1084) 等变更合并。核对的最新 main 为 [0d85a887](https://github.com/imokokok/Insight/commit/0d85a8878f128654a5e1658e908142d821af5990)，[生产部署](https://github.com/imokokok/Insight/actions/runs/50449181945)及两项烟测通过。

上述结果说明代码已部署。Jupiter 实测发生在本地，生产环境的 Jupiter 实际调用尚未核验。候选数据读取也不代表对应市场已开放 Telegram 风险评估。文档要求的完整市场准入和证据验证仍未全部完成。
