# Telegram 市场扩展交付状态

核对时间为 2026-12-20，Asia/Shanghai。

## 生产基线

- 本轮开发前核对的生产部署为 `aa1e4905c32d68988c4227701ac555e02cbd47ba`（`/api/health/release` 返回该 SHA，`/api/v1/health/ping` 返回 200）。
- 本轮开始时远端 main 已前进到 `4eb66481`（D1 pool cost cron/构建刷新），开发分支在合入前 rebase 到该基线。
- 本轮改动经 PR #1096 合并（squash 提交 `a94276daac6ff461580692abd4ae8d2fba288f5e`），Production deploy run 50517264616 成功；上线后 `/api/health/release` 返回同一 SHA，`/api/v1/health/ping` 返回 200，Telegram Worker 部署步骤通过。
- Jupiter Lend 扩展经 PR #1101 合并（squash 提交 `bb0fa6666e19d0d3ae7041d8b8dc1ab03615d92b`），Production deploy run 50524402847 成功；上线后 `/api/health/release` 返回同一 SHA，`/api/v1/health/ping` 返回 200，Telegram Worker 部署步骤通过。
- 生产环境 Jupiter 调用由 PR #1102 新增的手动 workflow 核验：run 50525426805 使用生产 `CRON_SECRET` 调用 `/api/ops/jupiter-lend-probe`，返回 `Jupiter production probe ok: earn market 2, borrow vault 1`。该探针只返回市场身份与时间，不返回 API key。
- 下方“开放”表示代码层面的 Telegram allowlist 与证据路径；生产 SHA、线上探活与 Jupiter 上游调用已按上述记录复核。

## 证据层闭环

- evidence contract v3 为三场景强制格式，verifier 拒绝 v2。新增 observation 的 `consumers` 指针绑定被签名的请求字段，关键 observation 必须有来源身份、schema 版本、market ID、资产 ID、可取回的原始 payload 或 locator 加 digest、observedAt、retrievedAt、maxAgeSeconds 和来源复核方法。
- VERIFIED 要求按来源类型复核：HTTP API 用 payload replay，EVM/Solana RPC 用 block 锚点或明确 read window，签名证明用 attestation provider。非 VERIFIED 不得进入 replay 白名单冒充 VERIFIED。
- 失败关闭策略按场景区分并受逐 market policy 约束：SOURCE_REPORTED 仅在市场已登记且其 policy 明确允许降级时才 CAUTION（`telegramSourceReportedCautionAllowed`），未登记或未允许的市场一律 BLOCK；三个具备证据回放的试点（Ethereum Aave、Ethereum Spark、Solana Kamino）显式选择 SOURCE_REPORTED 失败关闭。CONFLICT 在所有场景 BLOCK，STALE 在借贷与永续 BLOCK，UNAVAILABLE 在 DEX BLOCK，UNMAPPED 在借贷与永续 BLOCK。所有非 VERIFIED 路径都阻止 ALLOW 并给出可展示原因；评估端与 verifier 端使用同一 policy 解析，verifier 会复算门控并拒绝结果不一致的 assessment。
- 已补的试点演练包括 Aave payload digest 篡改、Aave 关键输入 SOURCE_REPORTED、Spark market/asset ID 错配，以及从 assessment 构造到 verifier 的集成校验。正常重放、超龄或缺失、价格冲突与 ID 错配沿用各试点已有测试。

## 已开放 Telegram 风险评估的市场

- 借贷：注册表共 26 个协议与链组合。Ethereum Aave V3 WETH/USDC、Ethereum SparkLend WETH/USDC 与 Solana Kamino Main USDC（仅供给）是三个具备逐市场身份与证据回放的试点。新增 **Morpho Blue · Ethereum** 候选路径（`morpho-blue-ethereum`）：要求 32 字节 market ID，在固定以太坊区块读取 `idToMarketParams` 与 `market`，绑定部署地址、区块号/哈希、token 资产 ID 与原始 JSON 摘要；协议参数为 SOURCE_REPORTED，oracle 行保持 UNAVAILABLE，因此只返回 CAUTION，绝不返回 ALLOW。读取失败、区块超过 120 秒、部署或 market 身份不符均失败关闭为 BLOCK。其余组合仍按情景金额输入。
- **Jupiter Lend Solana** 候选路径：`jupiter-lend-earn-solana`（USDC/WSOL/USDT 三个已审 reserve，用 `assetMint` 选择）与 `jupiter-lend-borrow-solana`（main market 的 vault 1 WSOL/USDC、vault 4 JupSOL/WSOL，用 `vaultId` 选择）。绑定 `mainnet-beta` cluster、market、精确 mint/vault ID、API endpoint/schema/原始响应摘要及 provider 时间戳；Earn 使用 reserve 更新时间，Borrow 使用 oracle 时间戳，超过 900 秒即失败关闭。协议参数为 SOURCE_REPORTED，oracle 行保持 UNAVAILABLE，只返回 CAUTION。缺少 `JUPITER_API_KEY`、读取失败、时间戳过期或 market 身份不符均 BLOCK。Mini App 边界与 verifier 使用同一已审市场清单。生产调用已由 run 50525426805 核验。
- DEX：在原有 9 条固定路线之外新增 5 条 quote-only 单池路线，profile ID 为 `ethereum-uniswap-v3-usdc-weth-3000`、`ethereum-uniswap-v3-usdc-usdt-100`、`arbitrum-uniswap-v3-weth-usdc-500`、`base-uniswap-v3-usdc-cbbtc-500`、`bnb-pancakeswap-v3-usdt-btcb-500`。每条绑定精确池地址、fee tier、合约代码身份与 block 报价，并以 oracle-consensus 的独立 USD 基准做偏离检查。新路线只返回 CAUTION，不产生 ALLOW，也没有 guarded 模式。
- 永续：新增 Lighter BTC（market ID 1）与 ETH（market ID 0）；Hyperliquid 与 Aster 的 SOL、XRP、DOGE、PEPE 开放；HYPE 仅在 CoinGecko HYPE-USD 参考新鲜且独立时开放。候选来源为 Lighter 公开订单簿、Hyperliquid Info、Aster fapi，独立基准为 Coinbase exchange ticker，HYPE 使用 CoinGecko。这些候选均为 SOURCE_REPORTED，证据门控后返回 CAUTION；基准缺失、过期或冲突时降级为 BLOCK 或 CAUTION，绝不返回 ALLOW。
- **xyz HIP-3 宏观市场**（`hyperliquid-hip3-perps-mainnet` + `dex: xyz`）：SP500、XYZ100、GOLD、SILVER、CL、BRENTOIL 经证据绑定候选适配器接入。指数基准为 CNBC 1D 分钟 bar 的最后收盘价与交易所时间戳（120 秒时效），商品基准为 CNBC 前月期货公开报价（60 秒时效）；商品交易时段使用带日期的 CME/ICE 休市日历（2026–2027 完整休市日，提前收盘保守按休市处理，未覆盖年份仍为 unknown 并失败关闭）。基准缺失、过期、未来时间、时段未知或闭市、偏离超过 200 bps 均失败关闭；候选 observation 为 SOURCE_REPORTED，门控后只返回 CAUTION。当前 Hyperliquid xyz 宇宙未上线 SP500 与 BRENTOIL，运行时会失败关闭而不是伪造价格。

## 保持关闭的市场

- Variational：2026-12-20 复查公开文档，读 API（`/metadata/v2/stats`）仍为 Legacy，trading API 标注仍在开发、尚不可用；indicative quote 不是 CLOB 深度且缓存最长 600 秒，不满足 size-specific RFQ quote 与严格 freshness 门槛，保持关闭。
- THORChain：产品未承诺评估跨链路线，不实现专用 adapter（quote、RUNE 中间池、最终性/退款），保持关闭。
- Robinhood Chain Morpho：逐 market 的 oracle 构造（Chainlink feed、heartbeat/deviation、Midas NAV 与赎回约束）与 NAV 准确性证明未完成，保持关闭。
- Robinhood Chain Uniswap：4 个候选池只有单区块读取器；Robinhood Chain 尚无已审 oracle-consensus 独立基准与代码身份 pin，且候选包含代币化股票/长尾资产，按“不接长尾 token”保持关闭。
- HyperCore Earn 与 Spot：reserve 响应没有来源时间戳（`observedAt` 为 null），spot 仅有订单簿时间；原始响应存证、token index、状态版本、独立复核路径及生产主网 precompile 能力尚未确认，保持关闭。

## 测试与验收边界

- 本地全量 Jest 通过：494 个 suite 通过、1 个跳过，4271 个测试通过、1 个跳过；telegram-bot worker 测试（`node --test`）98 通过；改动文件通过 tsc、ESLint 与 Prettier。CI 首轮因无扩展名 import 在 `node --test` 下失败，改用显式 `.ts` 后重跑全绿并合入。
- 单元测试和本地代码通过不等于生产验收。四场景人工验收清单仍为 NOT RUN。线上版本已用 `/api/health/release` 与 `/api/v1/health/ping` 复核，CLI/Worker 部署与 smoke 由 Production deploy run 50517264616 与 50524402847 验证；Jupiter 生产调用由 run 50525426805 核验。
