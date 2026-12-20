# Telegram 市场扩展交付状态

核对时间为 2026-12-20，Asia/Shanghai。

## 生产基线

- 本轮开发前核对的生产部署为 `aa1e4905c32d68988c4227701ac555e02cbd47ba`（`/api/health/release` 返回该 SHA，`/api/v1/health/ping` 返回 200）。
- 本轮开始时远端 main 已前进到 `4eb66481`（D1 pool cost cron/构建刷新），开发分支在合入前 rebase 到该基线。
- 本轮改动经 PR #1096 合并（squash 提交 `a94276daac6ff461580692abd4ae8d2fba288f5e`），Production deploy run 50517264616 成功；上线后 `/api/health/release` 返回同一 SHA，`/api/v1/health/ping` 返回 200，Telegram Worker 部署步骤通过。
- Jupiter Lend 扩展经 PR #1101 合并（squash 提交 `bb0fa6666e19d0d3ae7041d8b8dc1ab03615d92b`），Production deploy run 50524402847 成功；上线后 `/api/health/release` 返回同一 SHA，`/api/v1/health/ping` 返回 200，Telegram Worker 部署步骤通过。
- 生产环境 Jupiter 调用由 PR #1102 新增的手动 workflow 核验：run 50525426805 使用生产 `CRON_SECRET` 调用 `/api/ops/jupiter-lend-probe`，返回 `Jupiter production probe ok: earn market 2, borrow vault 1`。该探针只返回市场身份与时间，不返回 API key。
- HyperCore Earn 扩展经 PR #1106 合并（squash 提交 `7b495fd4e2f78795ef26f62c2e3bdfe603c80c84`，Production deploy run 50530199300）。随后三次生产探针诊断与修复：PR #1108（探针输出响应体与状态码，deploy run 50530969108）、PR #1109（分段失败码 `HYPERCORE_INFO_READ_FAILED`/`HYPERCORE_EVM_READ_FAILED`，deploy run 50531609656）、PR #1110（viem 客户端替换为有界直连 JSON-RPC：`eth_chainId`、`eth_getBlockByNumber`、`eth_call` 读 pinned block precompile，deploy run 50534486888，release `41f5ed5e`）。
- 继续两轮生产修复：PR #1112（HyperCore Info 响应改为有界 `response.text()` 读取并带 `HYPERCORE_INFO_HTTP_<status>` 状态码，deploy run 50535426890，release `c40badb1`）、PR #1113（reserve supply/balance 定点修正为 1e8，`HYPERCORE_AMOUNT_SCALE = 100_000_000`，deploy run 50536860263）。
- 生产环境 HyperCore 调用由手动 workflow `verify-hypercore-production.yml` 核验：run 50537208394 使用生产 `CRON_SECRET` 调用 `/api/ops/hypercore-lend-probe`，返回 `HyperCore production probe ok: asset HYPE, token index 150, block 0x33d4342`。上线后 `/api/health/release` 返回 `80e0f45c9bfd8192a3ad912b93da5ed0566f628c`，`/api/v1/health/ping` 返回 200。
- 下方“开放”表示代码层面的 Telegram allowlist 与证据路径；生产 SHA、线上探活与 Jupiter、HyperCore 上游调用已按上述记录复核。

## 证据层闭环

- evidence contract v3 为三场景强制格式，verifier 拒绝 v2。新增 observation 的 `consumers` 指针绑定被签名的请求字段，关键 observation 必须有来源身份、schema 版本、market ID、资产 ID、可取回的原始 payload 或 locator 加 digest、observedAt、retrievedAt、maxAgeSeconds 和来源复核方法。
- VERIFIED 要求按来源类型复核：HTTP API 用 payload replay，EVM/Solana RPC 用 block 锚点或明确 read window，签名证明用 attestation provider。非 VERIFIED 不得进入 replay 白名单冒充 VERIFIED。
- 失败关闭策略按场景区分并受逐 market policy 约束：SOURCE_REPORTED 仅在市场已登记且其 policy 明确允许降级时才 CAUTION（`telegramSourceReportedCautionAllowed`），未登记或未允许的市场一律 BLOCK；三个具备证据回放的试点（Ethereum Aave、Ethereum Spark、Solana Kamino）显式选择 SOURCE_REPORTED 失败关闭。CONFLICT 在所有场景 BLOCK，STALE 在借贷与永续 BLOCK，UNAVAILABLE 在 DEX BLOCK，UNMAPPED 在借贷与永续 BLOCK。所有非 VERIFIED 路径都阻止 ALLOW 并给出可展示原因；评估端与 verifier 端使用同一 policy 解析，verifier 会复算门控并拒绝结果不一致的 assessment。
- 已补的试点演练包括 Aave payload digest 篡改、Aave 关键输入 SOURCE_REPORTED、Spark market/asset ID 错配，以及从 assessment 构造到 verifier 的集成校验。正常重放、超龄或缺失、价格冲突与 ID 错配沿用各试点已有测试。

## 已开放 Telegram 风险评估的市场

- 借贷：注册表共 27 个协议与链组合。Ethereum Aave V3 WETH/USDC、Ethereum SparkLend WETH/USDC 与 Solana Kamino Main USDC（仅供给）是三个具备逐市场身份与证据回放的试点。新增 **Morpho Blue · Ethereum** 候选路径（`morpho-blue-ethereum`）：要求 32 字节 market ID，在固定以太坊区块读取 `idToMarketParams` 与 `market`，绑定部署地址、区块号/哈希、token 资产 ID 与原始 JSON 摘要；协议参数为 SOURCE_REPORTED，oracle 行保持 UNAVAILABLE，因此只返回 CAUTION，绝不返回 ALLOW。读取失败、区块超过 120 秒、部署或 market 身份不符均失败关闭为 BLOCK。其余组合仍按情景金额输入。
- **Jupiter Lend Solana** 候选路径：`jupiter-lend-earn-solana`（USDC/WSOL/USDT 三个已审 reserve，用 `assetMint` 选择）与 `jupiter-lend-borrow-solana`（main market 的 vault 1 WSOL/USDC、vault 4 JupSOL/WSOL，用 `vaultId` 选择）。绑定 `mainnet-beta` cluster、market、精确 mint/vault ID、API endpoint/schema/原始响应摘要及 provider 时间戳；Earn 使用 reserve 更新时间，Borrow 使用 oracle 时间戳，超过 900 秒即失败关闭。协议参数为 SOURCE_REPORTED，oracle 行保持 UNAVAILABLE，只返回 CAUTION。缺少 `JUPITER_API_KEY`、读取失败、时间戳过期或 market 身份不符均 BLOCK。Mini App 边界与 verifier 使用同一已审市场清单。生产调用已由 run 50525426805 核验。
- **HyperCore Earn（HYPE，asset 150）** 候选路径（`hypercore-earn-hype`）：证据链为 HyperCore Info API 命名 reserve 读取 + HyperEVM pinned block 的 L1 precompile 直读（`0x...0812`，`L1Read.borrowLendReserveState(uint64)`），跨核 token index、LTV（Info 侧换算 bps 与 precompile 字段一致）、oracle 价格（1e6 定点）、supply（1e8 定点，`HYPERCORE_AMOUNT_SCALE`）与区块新鲜度（120 秒）。协议参数为 SOURCE_REPORTED，oracle 行保持 UNAVAILABLE，只返回 CAUTION，绝不返回 ALLOW。Info 或 EVM 读取失败、链 ID/区块不符、LTV/oracle/supply 不一致、区块过期均失败关闭为 BLOCK。生产调用已由 run 50537208394 核验。
- DEX：在原有 9 条固定路线之外新增 5 条 quote-only 单池路线，profile ID 为 `ethereum-uniswap-v3-usdc-weth-3000`、`ethereum-uniswap-v3-usdc-usdt-100`、`arbitrum-uniswap-v3-weth-usdc-500`、`base-uniswap-v3-usdc-cbbtc-500`、`bnb-pancakeswap-v3-usdt-btcb-500`。每条绑定精确池地址、fee tier、合约代码身份与 block 报价，并以 oracle-consensus 的独立 USD 基准做偏离检查。新路线只返回 CAUTION，不产生 ALLOW，也没有 guarded 模式。
- 永续：新增 Lighter BTC（market ID 1）与 ETH（market ID 0）；Hyperliquid 与 Aster 的 SOL、XRP、DOGE、PEPE 开放；HYPE 仅在 CoinGecko HYPE-USD 参考新鲜且独立时开放。候选来源为 Lighter 公开订单簿、Hyperliquid Info、Aster fapi，独立基准为 Coinbase exchange ticker，HYPE 使用 CoinGecko。这些候选均为 SOURCE_REPORTED，证据门控后返回 CAUTION；基准缺失、过期或冲突时降级为 BLOCK 或 CAUTION，绝不返回 ALLOW。
- **xyz HIP-3 宏观市场**（`hyperliquid-hip3-perps-mainnet` + `dex: xyz`）：SP500、XYZ100、GOLD、SILVER、CL、BRENTOIL 经证据绑定候选适配器接入。指数基准为 CNBC 1D 分钟 bar 的最后收盘价与交易所时间戳（120 秒时效），商品基准为 CNBC 前月期货公开报价（60 秒时效）；商品交易时段使用带日期的 CME/ICE 休市日历（2026–2027 完整休市日，提前收盘保守按休市处理，未覆盖年份仍为 unknown 并失败关闭）。基准缺失、过期、未来时间、时段未知或闭市、偏离超过 200 bps 均失败关闭；候选 observation 为 SOURCE_REPORTED，门控后只返回 CAUTION。当前 Hyperliquid xyz 宇宙未上线 SP500 与 BRENTOIL，运行时会失败关闭而不是伪造价格。

## 保持关闭的市场

- Variational：2026-12-20 复查公开文档，读 API（`/metadata/v2/stats`）仍为 Legacy，indicative quote 不是 CLOB 深度且缓存最长 600 秒。同日复查新增的 Omni REST API（instruments/ticker/orders/fills，OpenAPI 3.1）：仍为 **early access**，官方声明预期 breaking changes 与暂时低速率限制，尚无 websocket，且所有端点（含 `/v1/status`、`/v1/openapi.json`）都要求 Ed25519 签名 key，无 keyless 公共读路径；mainnet base URL 标注 "rolling out soon"。迁移路径已明确（key 制备同 Jupiter、真订单/instrument 模型），但 GA + 稳定 schema + 速率放宽前不满足生产准入，保持关闭。
- THORChain：产品未承诺评估跨链路线，不实现专用 adapter，保持关闭。2026-12-20 评估：开放需(1) Midgard quote 专用适配器（RUNE 中间池两跳合成价，本沙箱四个 Nine Realms 主机均不可达，接入前需基础设施核验）；(2) 跨链无单一区块报价锚点的证据模型改造（逐链确认数、显式 read window）；(3) 最终性/退款语义（失败模式是退款并损失网络费，现有 BLOCK/CAUTION 语义需扩充）；(4) 独立基准可用现有 oracle-consensus（ETH-USD/BTC-USD 生产可用，成本最低项）。adapter 与政策改造成本为四条候选最高，收益不明确，维持产品未决策状态。
- Robinhood Chain Morpho：2026-12-20 链上调查完成（Morpho Blue `0x9d53d5e3`，4663 共 916 市场，stock token 抵押 50 个）。头部市场身份与 oracle 构造已逐项核验：SPY/USDG LLTV 77%（borrow $245K，MorphoChainlinkOracle，单 base feed、无任何 staleness 上限，`price()` 与 feed `latestAnswer` 完全一致）；NVDA/USDG 与 AAPL/USDG LLTV 62.5%（定制双 feed oracle：`MAX_QUOTE_AGE` 90 000 秒=25h、`MAX_BASE_AGE` 349 200 秒=97h、`StaleQuote` 事件、`oraclePaused`）。base feed 为 4663 原生 Chainlink 风格聚合器（RHSPY/RHNVDA/RH-AAPL/USDG，8 位小数）；周日 05:02 UTC 实测股票 feed 滞后 30–37h（美股休市不更新，属设计内）。两个 NVDA oracle 价格差 ~0.19%，与 feed 组合价的构成差异未完全解释，标记为关注点。保持关闭的剩余阻塞：(1) 股票独立 USD 基准未获生产准入（Alpaca 适配器明确标注商用授权待批、不接生产；CNBC 仅审过指数/商品基准，个股未审）；(2) 开放需引入“休市时段最后收盘价有效”的 session-aware 新鲜度政策（NYSE 日历已在仓库内，属产品政策决定而非管道工作）；(3) 发行方赎回约束（周末流动性）未形成可执行条款。Midas NAV 仅涉及 mGLO 等非 stock 市场，与 Robinhood Earn stock 市场无关。
- Robinhood Chain Uniswap：2026-12-20 链上复核 4 个候选池：3 个活跃（WETH/USDG 100、NVDA/USDG 500、SPY/USDG 500，factory `getPool` 全部匹配），GOOGL/USDG 池 `liquidity = 0` 为死池。池内隐含价与 RH feed 对比：NVDA 偏低 ~1%、SPY 偏高 ~0.2%、WETH/USDG ≈ $1543.5（与主流 ETH 价一致量级）。代码身份 pin 与单区块报价模式与已开放的 5 条 quote-only 路线同构，管道可行；WETH/USDG 为唯一具备现实基准路径的主流资产路线。股票池按同上 Morpho 结论（个股基准未审 + 长尾政策）保持关闭，WETH/USDG 待排序进开放清单。
- HyperCore Spot：仍缺完整的 Dex swap 证据与执行策略（专用路由、最终性）及独立 USD 基准路径，且仅有订单簿时间可用作时间戳，保持关闭；Earn 已按上述证据链开放，不改变 Spot 的关闭决定。

## 测试与验收边界

- 本地全量 Jest 通过：496 个 suite 通过、1 个跳过，4286 个测试通过、1 个跳过；telegram-bot worker 测试（`node --test`）98 通过；改动文件通过 tsc、ESLint 与 Prettier。
- 单元测试和本地代码通过不等于生产验收。四场景人工验收清单仍为 NOT RUN。线上版本已用 `/api/health/release` 与 `/api/v1/health/ping` 复核，CLI/Worker 部署与 smoke 由各 Production deploy run 验证；Jupiter 生产调用由 run 50525426805 核验，HyperCore 生产调用由 run 50537208394 核验。
