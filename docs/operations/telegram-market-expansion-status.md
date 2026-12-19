# Telegram 市场扩展交付状态

核对时间为 2026-12-19，Asia/Shanghai。

## 生产基线

- 开发前核对的生产部署为 [1e26cf79](https://github.com/imokokok/Insight/commit/1e26cf7934a1b1a666d02fb5abb49d3969d48a83)，对应 [Production deploy run 50451433011](https://github.com/imokokok/Insight/actions/runs/50451433011) 成功，部署记录 8682381834，时间为 12-19 13:55（Asia/Shanghai）。
- 本轮工作期间远端 main 前进到 `ebfafa34`，开发分支已 rebase 到该基线。
- 本轮改动尚未部署，生产环境的应用版本、运行配置、allowlist 与上游 provider 版本均未核验。下方所有“开放”只表示代码层面的 Telegram allowlist，不表示线上已生效。

## 证据层闭环

- evidence contract v3 为三场景强制格式，verifier 拒绝 v2。新增 observation 的 `consumers` 指针绑定被签名的请求字段，关键 observation 必须有来源身份、schema 版本、market ID、资产 ID、可取回的原始 payload 或 locator 加 digest、observedAt、retrievedAt、maxAgeSeconds 和来源复核方法。
- VERIFIED 要求按来源类型复核：HTTP API 用 payload replay，EVM/Solana RPC 用 block 锚点或明确 read window，签名证明用 attestation provider。非 VERIFIED 不得进入 replay 白名单冒充 VERIFIED。
- 失败关闭策略按场景区分并受逐 market policy 约束：SOURCE_REPORTED 仅在市场已登记且其 policy 明确允许降级时才 CAUTION（`telegramSourceReportedCautionAllowed`），未登记或未允许的市场一律 BLOCK；三个具备证据回放的试点（Ethereum Aave、Ethereum Spark、Solana Kamino）显式选择 SOURCE_REPORTED 失败关闭。CONFLICT 在所有场景 BLOCK，STALE 在借贷与永续 BLOCK，UNAVAILABLE 在 DEX BLOCK，UNMAPPED 在借贷与永续 BLOCK。所有非 VERIFIED 路径都阻止 ALLOW 并给出可展示原因；评估端与 verifier 端使用同一 policy 解析，verifier 会复算门控并拒绝结果不一致的 assessment。
- 已补的试点演练包括 Aave payload digest 篡改、Aave 关键输入 SOURCE_REPORTED、Spark market/asset ID 错配，以及从 assessment 构造到 verifier 的集成校验。正常重放、超龄或缺失、价格冲突与 ID 错配沿用各试点已有测试。

## 已开放 Telegram 风险评估的市场

- 借贷：保留原有 20 个 EVM 协议与链组合。Ethereum Aave V3 WETH/USDC、Ethereum SparkLend WETH/USDC 与 Solana Kamino Main USDC（仅供给）是三个具备逐市场身份与证据回放的试点，其余组合仍按情景金额输入。
- DEX：在原有 9 条固定路线之外新增 5 条 quote-only 单池路线，profile ID 为 `ethereum-uniswap-v3-usdc-weth-3000`、`ethereum-uniswap-v3-usdc-usdt-100`、`arbitrum-uniswap-v3-weth-usdc-500`、`base-uniswap-v3-usdc-cbbtc-500`、`bnb-pancakeswap-v3-usdt-btcb-500`。每条绑定精确池地址、fee tier、合约代码身份与 block 报价，并以 oracle-consensus 的独立 USD 基准做偏离检查。新路线只返回 CAUTION，不产生 ALLOW，也没有 guarded 模式。
- 永续：新增 Lighter BTC（market ID 1）与 ETH（market ID 0）；Hyperliquid 与 Aster 的 SOL、XRP、DOGE、PEPE 开放；HYPE 仅在 CoinGecko HYPE-USD 参考新鲜且独立时开放。候选来源为 Lighter 公开订单簿、Hyperliquid Info、Aster fapi，独立基准为 Coinbase exchange ticker，HYPE 使用 CoinGecko。这些候选均为 SOURCE_REPORTED，证据门控后返回 CAUTION；基准缺失、过期或冲突时降级为 BLOCK 或 CAUTION，绝不返回 ALLOW。

## 保持关闭的市场

- xyz HIP-3 指数与商品：缺可复核的独立基准，商品缺指定日期日历，时段保持未知，不进入 Telegram allowlist。
- Variational：RFQ/OLP 的 indicative quote 不是 CLOB 深度，公开 read API 为 Legacy 且有最长 600 秒缓存，不套用通用深度字段。
- THORChain 跨链 swap、HyperCore 原生借贷与现货：需要专用路由、最终性或资产索引证据，非本轮单链 AMM 范围。
- Robinhood Chain Morpho/Uniswap、Jupiter Lend Earn/Borrow、Morpho Blue Ethereum：数据读取存在，但 NAV 来源、独立基准或生产调用尚未达到逐市场准入标准，保持候选状态。
- Jupiter Borrow 本地实测 HTTP 200、89 个 vault 全部解析成功；生产环境的 Jupiter 实际调用仍未核验。

## 测试与验收边界

- 本轮合并后的全量 Jest 在本地通过：493 个 suite 通过、1 个跳过，4255 个测试通过、1 个跳过。类型检查在依赖 reinstall 后复验。
- 单元测试和本地代码通过不等于生产验收。四场景人工验收清单仍为 NOT RUN，生产部署与用户侧报告交付尚未执行；本轮不把这些项写成已完成。
