# Telegram 市场扩展交付状态

核对时间为 2026-12-23，Asia/Shanghai。

## 2026-12-22 修复记录

- 生产 503 根因：`#1181` 退役旧 registry 回退后，D1 forward-only 快照只有 Pyth Solana 已验证来源，其余 12 家 provider 以 `omitted:source_not_verified` 记录。`resolveProvidersForSymbol` 把一次成功的空读取当作权威，排除了以太坊/Solana 共识价格所需的所有非 Pyth provider，`getConsensusPrice` 以 `consensus-price-service` 失败，`/api/telegram/scenario-assessment` 返回 `SCENARIO_SOURCE_UNAVAILABLE` 503，借贷、永续与 DEX 评估均无法交付。
- 修复：`getAllActiveFeedsByProviderWithStatus` 透出 `includedProviders`（schema v2 `providerStatuses` 中 `state: included` 的集合）；`resolveProvidersForSymbol` 仅对 included provider 与旧版完整快照保持权威，对 `omitted:source_not_verified` 的 provider 回退 curated 静态支持。读取失败仍走原失败关闭路径。
- 第二处回归：`ETHEREUM_UNISWAP_V3_QUOTER_V2` 常量不满足 EIP-55 校验和，viem `isAddress` 拒绝，导致 `ethereum-uniswap-v3-*` 与 `arbitrum-uniswap-v3-weth-usdc-500` 在 `assertUniswapV3MarketProfile` 阶段全部抛错；已修正为 `0x61FFe014ba17989E743c5f6cB21fF9697530b21E`，并新增所有 reviewed profile 的地址断言测试。
- 交互修复：移除 `#1183` 引入的重复 `hip4-confirm:` 回调分支，使 HIP-4 确认继续走消耗报价、设置 `confirmedHip4Quote` 并触发 `hip4` 评估的处理器；Mini App 在 quote-only 模式把滑点字段标为 `Jupiter 报价滑点（bps）` 并附「仅用于报价、不提交交易」说明，Bot 摘要对 Jupiter 报价滑点回显参数值而非「仅报价，不适用」。
- 本地复核：root 与 `telegram-bot` tsc、ESLint、Prettier 通过；8 个相关 Jest suite 112 项、`node --test telegram-bot/test/*.test.mts` 108 项通过。生产复核以本轮 PR 部署后的 release SHA、烟测与四场景人工回测为准；人工验收仍为 NOT RUN，HIP-4 testnet 盘口单边/空簿属场所状态，不在本轮代码修复范围内。

## 当前发布与范围

- [PR #1159](https://github.com/imokokok/Insight/pull/1159) 的市场预览代码已合入并部署，生产 SHA 为 `7b74285815f459b42f470a39420e65cba36df4c9`。[Production run 50651763248](https://github.com/imokokok/Insight/actions/runs/50651763248) 的 Telegram Worker 部署与烟测通过，release 接口返回同一 SHA，ping 返回 `live`。
- Telegram 的 `/market` 新增 HyperCore Spot 盘口估算、xyz 目录、Robinhood 发行方个股报价和 Variational 指示性规模报价四个只读入口。命令、覆盖范围和限制见[市场预览说明](./telegram-market-previews.md)。
- 预览不生成正式风险评级。HyperCore Earn、Jupiter 等既有风险评估路径维持原有准入边界。个股独立基准与商业授权、休市时效政策、Variational 正式规模报价条件和 HyperCore Spot 独立基准仍待解决。
- 2026-12-20 23:36（Asia/Shanghai）公共 xyz 目录实测包含 SP500 和 BRENTOIL，均未标记下架。挂牌状态不证明基准可用；本机 CNBC 两个报价端点请求失败，生产可用性未据此确认。
- Robinhood WETH/USDG 的历史 RPC 限流阻塞已通过 PR #1157 的专用 RPC 配置解决，[生产探针 run 50639869351](https://github.com/imokokok/Insight/actions/runs/50639869351) 通过。四场景人工验收仍为 NOT RUN。

以下记录保留各轮实施与历史诊断过程，当前状态以上述发布记录为准。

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
- DEX：在原有 9 条固定路线之外新增 6 条 quote-only 单池路线，profile ID 为 `ethereum-uniswap-v3-usdc-weth-3000`、`ethereum-uniswap-v3-usdc-usdt-100`、`arbitrum-uniswap-v3-weth-usdc-500`、`base-uniswap-v3-usdc-cbbtc-500`、`bnb-pancakeswap-v3-usdt-btcb-500`、`robinhood-uniswap-v3-weth-usdg-100`。每条绑定精确池地址、fee tier、合约代码身份与 block 报价，并以独立 USD 基准做偏离检查。新路线只返回 CAUTION，不产生 ALLOW，也没有 guarded 模式。
- **Robinhood Chain WETH/USDG** 候选路径（`robinhood-uniswap-v3-weth-usdg-100`，chain 4663）：绑定 0.01% WETH/USDG 池 `0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca`，factory/quoter/pool 运行时代码身份按块复核（2026-12-20 在块 142411948 实测固化），WETH 为 token0、USDG 为 token1，ETH 原生资产名与 WETH 同等准入（沿用 Base 车道惯例）。独立基准为混合形态：ETH/USD 走 oracle-consensus（≥2 个新鲜 provider 的既有 quorum 门槛），USDG/USD 走 Robinhood Chain 上的 Chainlink `USDG / USD` 聚合器（`0x61B7e5650328764B076A108EFF5fa7282a1B9aD2`）——生产 feed registry 中无任何 USDG 活跃 feed、consensus quorum 不可满足，故该腿按 HYPE 单一独立参考先例接入：逐块读取 `latestRoundData`，description/decimals 精确 pin、86400 秒 heartbeat 时效、价格 0.95–1.05 硬边界，全部失败关闭。偏离门限沿用 150 bps，超出即 `REVIEWED_V3_INDEPENDENT_BENCHMARK_CONFLICT`。生产调用经 PR #1157 配置专用 RPC 后，由 [run 50639869351](https://github.com/imokokok/Insight/actions/runs/50639869351) 核验通过。

### Robinhood 生产探针历史阻塞（2026-12-20，已解除）

- `/api/ops/robinhood-weth-usdg-probe` 与 `verify-robinhood-production.yml` 自引入起持续返回 503，失败码在 `ROBINHOOD_RPC_BLOCK_NUMBER_FAILED`、`GET_POOL_FAILED`、`POOL_TOKEN0_FAILED`、`POOL_FEE_FAILED`、`POOL_SLOT0_FAILED` 等阶段间随机跳变。
- 从 Cloudflare Worker 内部诊断 endpoint 直接实测：`eth_blockNumber` 单发 200；18 并发仅 2 个成功、16 个 429；18 串行 14 个成功；JSON-RPC 批量 18 个返回 429。进一步抓取 429 响应头与 body 得到 `retry-after: 14` 与 `{"error":{"code":429,"message":"Rate Limit Hit, limit will reset in 60 seconds"}}`，以及 burst 场景的 `Too Many Requests`。
- 决定性证据：完全相同的 `eth_call`（WETH/USDG 池 `token0()`）从本机经代理直连返回 200，从 Worker egress 在 60 秒冷却后仍返回 429。即 Robinhood 公共 RPC 对 Cloudflare Worker 的共享出口 IP 做了持续限流，这是外部基础设施限制，不是快照读取代码缺陷。
- 已尝试的软件侧缓解（均已合入 main 并有测试背书）：有界重试（PR #1133）、串行化 + 429 退避（PR #1141/#1147）、同 tick 调用合并为单个 JSON-RPC batch（PR #1152）、探针预算放宽到 60 秒。这些改动本身是通用韧性改进，但都无法绕过共享出口 IP 的外部限流。临时诊断 endpoint 与 workflow 诊断 step 已在清理 PR 中移除。
- 以上为历史阻塞。PR #1157 注入专用 RPC 并完成部署，生产探针 [run 50639869351](https://github.com/imokokok/Insight/actions/runs/50639869351) 已通过。
- 永续：新增 Lighter BTC（market ID 1）与 ETH（market ID 0）；Hyperliquid 与 Aster 的 SOL、XRP、DOGE、PEPE 开放；HYPE 仅在 CoinGecko HYPE-USD 参考新鲜且独立时开放。候选来源为 Lighter 公开订单簿、Hyperliquid Info、Aster fapi，独立基准为 Coinbase exchange ticker，HYPE 使用 CoinGecko。这些候选均为 SOURCE_REPORTED，证据门控后返回 CAUTION；基准缺失、过期或冲突时降级为 BLOCK 或 CAUTION，绝不返回 ALLOW。
- **xyz HIP-3 宏观市场**（`hyperliquid-hip3-perps-mainnet` + `dex: xyz`）：SP500、XYZ100、GOLD、SILVER、CL、BRENTOIL 经证据绑定候选适配器接入。指数基准为 CNBC 1D 分钟 bar 的最后收盘价与交易所时间戳（120 秒时效），商品基准为 CNBC 前月期货公开报价（60 秒时效）；商品交易时段使用带日期的 CME/ICE 休市日历（2026–2027 完整休市日，提前收盘保守按休市处理，未覆盖年份仍为 unknown 并失败关闭）。基准缺失、过期、未来时间、时段未知或闭市、偏离超过 200 bps 均失败关闭；候选 observation 为 SOURCE_REPORTED，门控后只返回 CAUTION。2026-12-20 23:36（Asia/Shanghai）公共目录中 SP500 与 BRENTOIL 均已挂牌且未标记下架。独立基准与时效仍需满足条件。

## 保持关闭的市场

- Variational：2026-12-20 复查公开文档，读 API（`/metadata/v2/stats`）仍为 Legacy，indicative quote 不是 CLOB 深度且缓存最长 600 秒。同日复查新增的 Omni REST API（instruments/ticker/orders/fills，OpenAPI 3.1）：仍为 **early access**，官方声明预期 breaking changes 与暂时低速率限制，尚无 websocket，且所有端点（含 `/v1/status`、`/v1/openapi.json`）都要求 Ed25519 签名 key，无 keyless 公共读路径；mainnet base URL 标注 "rolling out soon"。迁移路径已明确（key 制备同 Jupiter、真订单/instrument 模型），但 GA + 稳定 schema + 速率放宽前不满足生产准入，保持关闭。
- Robinhood Chain Morpho：2026-12-20 链上调查完成（Morpho Blue `0x9d53d5e3`，4663 共 916 市场，stock token 抵押 50 个）。头部市场身份与 oracle 构造已逐项核验：SPY/USDG LLTV 77%（borrow $245K，MorphoChainlinkOracle，单 base feed、无任何 staleness 上限，`price()` 与 feed `latestAnswer` 完全一致）；NVDA/USDG 与 AAPL/USDG LLTV 62.5%（定制双 feed oracle：`MAX_QUOTE_AGE` 90 000 秒=25h、`MAX_BASE_AGE` 349 200 秒=97h、`StaleQuote` 事件、`oraclePaused`）。base feed 为 4663 原生 Chainlink 风格聚合器（RHSPY/RHNVDA/RH-AAPL/USDG，8 位小数）；周日 05:02 UTC 实测股票 feed 滞后 30–37h（美股休市不更新，属设计内）。两个 NVDA oracle 价格差 ~0.19%，与 feed 组合价的构成差异未完全解释，标记为关注点。保持关闭的剩余阻塞：(1) 股票独立 USD 基准未获生产准入（Alpaca 适配器明确标注商用授权待批、不接生产；CNBC 仅审过指数/商品基准，个股未审）；(2) 开放需引入“休市时段最后收盘价有效”的 session-aware 新鲜度政策（NYSE 日历已在仓库内，属产品政策决定而非管道工作）；(3) 发行方赎回约束（周末流动性）未形成可执行条款。Midas NAV 仅涉及 mGLO 等非 stock 市场，与 Robinhood Earn stock 市场无关。
- Robinhood Chain Uniswap：WETH/USDG 已按上述证据链开放。其余候选池按“不接代币化股票/长尾 token”保持关闭：NVDA/USDG 500 与 SPY/USDG 500 活跃（2026-12-20 链上复核，隐含价对 RH feed 偏差分别 ~-1% 与 +0.2%），但个股基准与 session-aware 新鲜度政策未决；GOOGL/USDG 100 池 `liquidity = 0` 为死池，读取器会按池身份校验失败关闭。
- HyperCore Spot：仍缺完整的 Dex swap 证据与执行策略（专用路由、最终性）及独立 USD 基准路径，且仅有订单簿时间可用作时间戳，保持关闭；Earn 已按上述证据链开放，不改变 Spot 的关闭决定。

## 测试与验收边界

- 本地全量 Jest 通过：497 个 suite 通过、1 个跳过，4298 个测试通过、1 个跳过；telegram-bot worker 测试（`node --test`）98 通过；改动文件通过 tsc、ESLint 与 Prettier。
- 单元测试和本地代码通过不等于生产验收。四场景人工验收仍为 NOT RUN。Jupiter 生产调用由 run 50525426805 核验，HyperCore Earn 由 run 50537208394 核验，Robinhood WETH/USDG 由 run 50639869351 核验通过。最新预览发布及烟测见上方记录。
