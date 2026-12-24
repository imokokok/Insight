# Insight Feed 收录清单（reviewed Feed document）

**建立日期：** 2026-12-23（Asia/Shanghai）
**依据：** `~/Desktop/Insight-feed-reserve-plan.md`（2026-12-17 整理，2026-12-21 按已接入范围更新；借贷 27 个协议 / 永续 4 个 venue / DEX 15 条单池路线）；`AGENTS.md` "Feed registry policy (D1-only, forward-only)"；`README.md` Coverage 段；`docs/operations/telegram-market-expansion-status.md`；`src/lib/oracles/services/feedDiscovery/pythForwardOnlyFeedRegistrySource.ts`。
**定位：** 本文件是 `AGENTS.md` 要求的「reviewed Feed document」，承载「进文档 → owner 审核 → 入 D1 registry」流程的**文档与审核基准**。列出储备计划要求的全部 Feed、已通过 owner 审核并进入 D1 publisher 的精确键，以及剩余缺项的状态与核验要求。

**2026-12-23 实施更新（owner 授权「真正补齐缺口、只维护这些需要的 feed」）：** 已在 `src/lib/oracles/constants/reviewedFeedCatalog.ts` 把储备计划要求的 `(chainId, USD base)` 精确集合固化为 Chainlink allowlist（6 条 EVM 部署链、154 个来自版本化 `chainlinkCatalog.json` 的精确代理地址），并由 `chainlinkForwardOnlyFeedRegistrySource.ts` 逐条验证 `description()`、`decimals()`、`latestRoundData()` 新鲜度后，与 Pyth 16 条一起经 `publishReviewedFeedRegistry()` 合并发布到 D1。集合严格等于「Feed 文档要求的集合」，不收录 `ADA/AVAX/BCH/COMP/CRV/MKR/SNX` 等计划外 ticker。

**2026-12-23 第二轮扩展（owner 授权「参照旧架构补充可获得的数据」）：** 新增 6 个已验证 provider source（Chainlink Solana、Band、DIA、Supra、Flare、API3），全部并入同一 forward-only registry，见下方「当前状态」第 2 条；`chainlinkSolanaOnChainService` 的 legacy 验证目录（RDD OCR2）复用为 Chainlink Solana 精确身份源。

**2026-12-23 第三轮扩展（owner 授权「继续找更多可获得的 oracle 数据」）：** 新增 2 个已验证 provider source——WINkLink Tron（官方 mainnet 聚合器地址，`triggerconstantcontract` `latestRoundData()`，顺序节流 + 有界退避应对 trongrid 信用暂停）与 Reflector Stellar pubnet（SEP-40 `lastprice()`，asset ScVal 取自合约自身 `assets()`，绝不 trap；SDK 解析 + 序列化证据窗口）。生产回执（2026-12-23 09:02 UTC，`d1-feed-registry-publish.yml` run `51293446407`）：**`row_count=288`、`excluded_count=52`、`activated=true`、`hourly_written=5`、`version=v1-1798016751846-06e0f6e2...`；生产 SHA `767916d1`**。manifest 9 个 provider ID 完整（chainlink 覆盖 EVM+Solana 两个 source），其余 4 家（`stork`/`redstone`/`twap`/`twap-token`）按边界段列明原因保持 `omitted:source_not_verified`。

> **重要边界：** 登记在本清单 ≠ 已启用、≠ 已进入 verdict、≠ 已进入 Telegram allowlist。2026-12-23 生产版本的 D1 publisher 实现 10 个 forward-only source（Chainlink EVM、Chainlink Solana、Pyth Solana/HyperEVM、Band、DIA、Supra、Flare、API3、WINkLink Tron、Reflector Stellar pubnet）。本地新增 twap-token；尚未发布。生产版本中其余 4 家 provider（`stork`：官方 registry 的 USD 现货 feed 未推送到任何已审链；`redstone`：认证网关需要 `REDSTONE_GATEWAY_API_KEY`，未配置；`twap` / `twap-token`：Uniswap V3 池 TWAP 属派生价且依赖其他 provider 的 USD 价换算，非独立基准）在快照中均为 `omitted:source_not_verified`。任何未收录 feed 按 `AGENTS.md` fail-closed。不得按 ticker 猜合约、market ID、pool ID 或 provider；不得为消费方开代码级旁路。按 2026-12-21 00:43 CST 决定，无法获取或缺少精确身份证据的条目记 `UNAVAILABLE / DEFERRED`，保留文档说明，不进入本阶段采集。

---

## 一、登记键与状态定义

每条 Feed 以复合键登记，不以 symbol 单独识别：

`场景 + 协议/venue + chain/network + assetId/contract 或 marketId + quoteCurrency + provider/source + decimals + heartbeat/freshness + conversion rule + market hours`

| 状态                     | 含义                                                                                                                                                    | 是否进入 D1 registry |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `REGISTERED`             | 已在 `resolveReviewedPythActiveMarketFeedKeys()` 的精确 allowlist 中，具备 canonical Pyth Core feed ID；运行时是否活跃仍取决于 publisher 当次抓取新鲜度 | 是（Pyth）           |
| `CANDIDATE_DOCUMENTED`   | 储备计划要求、消费场景明确，但缺精确身份 / provider 源 / 消费绑定或 owner 审核                                                                          | 否，待审核与源实现   |
| `EVIDENCE_ONLY`          | 目录发现、池报价、协议状态、审计证据类；不是 D1 价格 registry 的采集对象                                                                                | 否，按场景证据链管理 |
| `UNAVAILABLE / DEFERRED` | 已核实不可获取、商用授权未批或按 2026-12-21 决定退出本阶段；保留文档说明                                                                                | 否                   |

**用途分类**（沿用储备计划 §二）：`决策输入` / `独立核验与审计证据` / `目录发现`。只有被具体场景规则实际读取的字段标为 verdict 输入；`独立核验与审计证据` 中仅作说明或留档者标 evidence-only。

---

## 二、已收录 Feed（D1 registry allowlist）

### 2.1 Chainlink AggregatorV3（154 个精确 `(chainId, proxyAddress)`）

`reviewedFeedCatalog.ts` 按储备计划的资产清单 × 6 条 EVM 部署链，从版本化 `chainlinkCatalog.json`（version 2026-11-08）解析出 154 个精确 USD 代理地址，仅收录与该集合相交的条目：

| 链（chainId）     | 条目数 | 覆盖的储备计划资产                                                                                                                                                                                                  |
| ----------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ethereum（1）     | 26     | AAVE、ARB、BNB、BTC、CBBTC、DAI、ETH、EURC、FDUSD、GHO、GOOGL、LINK、NVDA、PYUSD、SOL、STETH、TBTC、TSLA、USDC、USDE、USDG、USDS、USDT、WSTETH、XAG、XAU                                                            |
| BNB Chain（56）   | 26     | AAPL、AAVE、AMZN、ASTER、BNB、BTC、CAKE、COIN、DAI、DOGE、ETH、FDUSD、GOOGL、LINK、NVDA、POL、SOL、TSLA、USDC、USDE、USDT、WSTETH、WTI、XAG、XAU、XRP                                                               |
| Polygon（137）    | 22     | AAPL、AAVE、AMZN、BNB、BTC、DAI、DOGE、ETH、GOOGL、LINK、MATICX、POL、SOL、TSLA、USDC、USDE、USDS、USDT、WBTC、XAG、XAU、XRP                                                                                        |
| HyperEVM（999）   | 9      | BTC、ETH、HYPE、KHYPE、SOL、UBTC、USDC、USDE、USDT                                                                                                                                                                  |
| Base（8453）      | 34     | AAPL、AAVE、AERO、AMZN、BNB、BTC、CBBTC、CBETH、CBXRP、COIN、DAI、DOGE、ETH、EURC、GHO、GOOGL、HYPE、JITOSOL、LBTC、LINK、NVDA、PEPE、POL、SOL、TBTC、TSLA、USDC、USDE、USDS、USDT、WBTC、XAG、XAU、XRP             |
| Arbitrum（42161） | 37     | AAPL、AAVE、AERO、AMZN、ARB、ASTER、BNB、BTC、CAKE、COIN、DAI、DOGE、ETH、EURC、GHO、GOOGL、HYPE、JLP、LINK、NVDA、PEPE、POL、PYUSD、SOL、STETH、TBTC、TSLA、USDC、USDE、USDG、USDS、USDT、WBTC、WTI、XAG、XAU、XRP |

每条活跃行绑定 `chainId` + 精确代理地址 + 链上 `description()`（忽略大小写以兼容 `cbBTC / USD`、`USDe / USD`）、`decimals()`，并按时效窗口 `max(heartbeat * 2, 120s)` 校验 `latestRoundData().updatedAt`；过期、描述/小数位不符或 RPC 不可用者记 `excludedCandidates: stale_or_unusable / source_unavailable`，不进入活跃行。`source` = `chainlink-reviewed-aggregator`，`sourceTimestampIsOracleUpdate = true`。

### 2.2 Pyth Core（16 条精确 feed ID）

代码 allowlist 共 16 条：`DOCUMENTED_PYTH_SOLANA_ALIASES` 12 条 + `DOCUMENTED_PYTH_HYPEREVM_ALIASES` 4 条；README 记为「15 条 audited Pyth feeds」（publisher 当次抓取会排除过期/不可用行，实际活跃行数以 D1 `feed_registry_rows` 为准）。`pythForwardOnlyFeedRegistrySource.ts` 中单测断言 16 个 active-market feed key。

| #   | 复合键（`provider:network:naturalKey`）                                                     | alias            | 类型           | 储备计划对应项                     | 消费场景 / 核验方式                                                                      | 状态         |
| --- | ------------------------------------------------------------------------------------------- | ---------------- | -------------- | ---------------------------------- | ---------------------------------------------------------------------------------------- | ------------ |
| 1   | `pyth:solana:mainnet-beta:ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d` | `SOL/USD`        | USD 价         | 加密资产 SOL；Solana 借贷/DEX/永续 | 借贷、永续、DEX；Pyth Solana push oracle PDA + publishTime                               | `REGISTERED` |
| 2   | `pyth:solana:mainnet-beta:c2289a6a43d2ce91c6f55caec370f4acc38a2ed477f58813334c6d03749ff2a4` | `MSOL/USD`       | USD 价         | BNB/XRP/SOL 包装 mSOL              | 借贷抵押估值；同上                                                                       | `REGISTERED` |
| 3   | `pyth:solana:mainnet-beta:eaa020c61cc479712813461ce153894a96a6c00b21ed0cfc2798d1f9a9e9c94a` | `USDC/USD`       | USD 价         | 稳定币 USDC                        | 借贷、永续保证金、DEX 路由；同上                                                         | `REGISTERED` |
| 4   | `pyth:solana:mainnet-beta:2b89b9dc8fdf9f34709a5b106b472f0f39bb6ca9ce04b0fd7f2e971688e2e53b` | `USDT/USD`       | USD 价         | 稳定币 USDT                        | 借贷、永续保证金、DEX 路由；同上                                                         | `REGISTERED` |
| 5   | `pyth:solana:mainnet-beta:c811abc82b4bad1f9bd711a2773ccaa935b03ecef974236942cec5e0eb845a3a` | `JLP/USD`        | USD 价         | BNB/XRP/SOL 包装 JLP               | Solana 借贷；同上（JLP NAV/赎回约束仍需单独证据）                                        | `REGISTERED` |
| 6   | `pyth:solana:mainnet-beta:f8d8d6b6c866c8b2624fb5b679ae846738725e5fc887fa8e927c8d8645018a2b` | `JUPSOL/SOL.RR`  | reference-rate | jupSOL 兑换率                      | 仅 reference-rate，USD-consensus 路由排除 `.RR`，不得冒充 USD 价                         | `REGISTERED` |
| 7   | `pyth:solana:mainnet-beta:8f257aab6e7698bb92b15511915e593d6f8eae914452f781874754b03d0c612b` | `LBTC/USD`       | USD 价         | BTC 包装 LBTC                      | 借贷抵押/DEX；USD 价已收录，储备/桥接关系与兑换率证据待补                                | `REGISTERED` |
| 8   | `pyth:solana:mainnet-beta:67be9f519b95cf24338801051f9a808eff0a578ccb388db73b7f6fe1de019ffb` | `JITOSOL/USD`    | USD 价         | BNB/XRP/SOL 包装 JitoSOL           | Solana 借贷；同上                                                                        | `REGISTERED` |
| 9   | `pyth:solana:mainnet-beta:01d577b07031e12635d2fb86af6ae938bdc2b6dba9602d8e8af34d44587566fc` | `JITOSOL/SOL.RR` | reference-rate | JitoSOL 兑换率                     | `.RR` 不得冒充 USD 价                                                                    | `REGISTERED` |
| 10  | `pyth:solana:mainnet-beta:046e7c1cf187195ba3174028ab3be75be88382956f7d4d4b6b507e727370f284` | `MSOL/SOL.RR`    | reference-rate | mSOL 兑换率                        | `.RR` 不得冒充 USD 价                                                                    | `REGISTERED` |
| 11  | `pyth:solana:mainnet-beta:76fa85158bf14ede77087fe3ae472f66213f6ea2f5b411cb2de472794990fa5c` | `EURC/USD`       | USD 价         | 稳定币 EURC                        | Base 借贷；`EURC/USD` 不等同 `EUR/USD`；同上                                             | `REGISTERED` |
| 12  | `pyth:solana:mainnet-beta:765d2ba906dbc32ca17cc11f5310a89e9ee1f6420508c63861f2f8ba4ee34bb2` | `XAU/USD`        | USD 价         | 商品基准 GOLD→XAU                  | 仅作 Pyth Solana 现货黄金参考；HIP-3 `GOLD` 基准另按 CNBC 前月期货政策审核，不可直接等同 | `REGISTERED` |
| 13  | `pyth:hyperevm:999:983b7cabc6fab548e15a5b05500da9b99c1682107b3e2ff289344116c10ac02c`        | `KHYPE/HYPE.RR`  | reference-rate | HYPE 包装 kHYPE 兑换率             | `.RR` 不得冒充 USD 价；HyperEVM `getPriceUnsafe` + publishTime                           | `REGISTERED` |
| 14  | `pyth:hyperevm:999:2837a61ae8165c018b0e406ac32b1527270e57b81f0069260afbef71b9cf8ffe`        | `KHYPE/USD`      | USD 价         | HYPE 包装 kHYPE                    | HyperEVM、HyperCore Earn、借贷/DEX；同上                                                 | `REGISTERED` |
| 15  | `pyth:hyperevm:999:cfc1303ea9f083b1b4f99e1369fb9d2611f3230d5ea33a6abf2f86071c089fdc`        | `USDT0/USD`      | USD 价         | 稳定币 USDT0                       | HyperEVM、HyperCore Earn；同上                                                           | `REGISTERED` |
| 16  | `pyth:hyperevm:999:4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b`        | `HYPE/USD`       | USD 价         | 加密资产 HYPE                      | HyperEVM、Hyperliquid/Aster 独立参考；1h heartbeat 时效门控                              | `REGISTERED` |

其中 12 条为 USD 价格 feed，4 条为 `.RR` reference-rate（USD-consensus 路由按正常谓词排除）。**校准说明：** 上述 16 条是储备计划里 Pyth Solana/HyperEVM sponsored 目录能够覆盖的全部条目，`PYTH_SOLANA_SPONSORED_FEEDS` 剩余 25 条（BSOL/USD、JUP/USD、PYTH/USD、CASH/USD、Equity.US.GLXY/USD 等）不在储备计划范围，不收录。

---

## 三、补齐缺项：资产价格与包装/兑换 Feed

下表把储备计划中**尚未进入 D1 registry** 的逐项资产 Feed 全部补齐登记，并标明已存在的精确身份线索与审核前置条件。状态未标 `REGISTERED` 者一律不采集、不进入 verdict。

### 3.1 加密资产 USD 参考价（缺 13 / 共 15）

| 资产    | 场景 / 需要登记的网络                                                                    | 精确身份与核验要求（待补）                                                                                                                                             | 状态                   |
| ------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `BTC`   | 借贷（Ethereum/Base/Arbitrum/BNB）、永续（Hyperliquid/Aster/Lighter）、DEX（Base/BNB）   | 按各协议/venue 实际链与 mint/contract、market ID 分开；高风险标的独立源交叉验证；当前 Pyth Solana/HyperEVM sponsored 无 `BTC/USD`，需 owner 审核新增已验证 provider 源 | `CANDIDATE_DOCUMENTED` |
| `ETH`   | 借贷（7 链）、永续（Hyperliquid/Aster/Lighter）、DEX（Ethereum/Arbitrum/Base/Robinhood） | 同上；Ethereum WETH/USDC 与 Base WETH/USDC 评估失败的最大缺口（见 2026-12-23 02:00 记录）                                                                              | `CANDIDATE_DOCUMENTED` |
| `SOL`   | 借贷、永续、DEX                                                                          | 已收录 `pyth:solana:mainnet-beta:ef0d8b6f...`；其他链/venue 的 `SOL` 不得复用该键                                                                                      | `REGISTERED`           |
| `BNB`   | 借贷（BNB Chain）、DEX（BNB PancakeSwap）                                                | BNB Chain 精确 token 与 USD 源；不可由 WBNB 1:1 推断                                                                                                                   | `CANDIDATE_DOCUMENTED` |
| `HYPE`  | HyperEVM、HyperCore Earn、永续、DEX                                                      | 已收录 `pyth:hyperevm:999:4279e31c...`；永续场景另需新鲜独立的 CoinGecko HYPE-USD 参考                                                                                 | `REGISTERED`           |
| `XRP`   | 永续（Hyperliquid/Aster）、借贷包装                                                      | 链/发行身份 + USD 源                                                                                                                                                   | `CANDIDATE_DOCUMENTED` |
| `DOGE`  | 永续（Hyperliquid/Aster）                                                                | 同上                                                                                                                                                                   | `CANDIDATE_DOCUMENTED` |
| `PEPE`  | 永续（Hyperliquid/Aster）                                                                | 同上，需按链固定 mint/contract                                                                                                                                         | `CANDIDATE_DOCUMENTED` |
| `ARB`   | 借贷（Arbitrum）                                                                         | Arbitrum 原生 token 合约 + USD 源                                                                                                                                      | `CANDIDATE_DOCUMENTED` |
| `LINK`  | 借贷（Ethereum/Arbitrum）                                                                | 按链合约分别登记                                                                                                                                                       | `CANDIDATE_DOCUMENTED` |
| `AAVE`  | 借贷（Ethereum/Base）                                                                    | 按链合约分别登记                                                                                                                                                       | `CANDIDATE_DOCUMENTED` |
| `AERO`  | 借贷（Base）                                                                             | Base 合约 + USD 源                                                                                                                                                     | `CANDIDATE_DOCUMENTED` |
| `CAKE`  | 借贷（BNB Chain）                                                                        | BNB Chain 合约 + USD 源                                                                                                                                                | `CANDIDATE_DOCUMENTED` |
| `ASTER` | 借贷（BNB Chain）                                                                        | BNB Chain 合约 + USD 源                                                                                                                                                | `CANDIDATE_DOCUMENTED` |
| `POL`   | 借贷/DEX（Polygon），含旧 `MATIC`→`POL` 迁移映射                                         | Polygon 合约 + 迁移生效状态；旧符号不得合并成错误资产                                                                                                                  | `CANDIDATE_DOCUMENTED` |

### 3.2 稳定币 USD 参考价（缺 7 / 共 11）

| 资产    | 场景                              | 精确身份 / 线索                                                                                                                                                                                                                            | 状态                   |
| ------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| `USDC`  | 借贷、perps 保证金、DEX           | 已收录 `pyth:solana:mainnet-beta:eaa020c6...`；各链 USDC 需独立映射，不得跨链复用                                                                                                                                                          | `REGISTERED`           |
| `USDT`  | 同上                              | 已收录 `pyth:solana:mainnet-beta:2b89b9dc...`；各链独立映射                                                                                                                                                                                | `REGISTERED`           |
| `DAI`   | 借贷（Ethereum/Polygon/Arbitrum） | 按链 token 合约登记，含脱锚幅度                                                                                                                                                                                                            | `CANDIDATE_DOCUMENTED` |
| `USDe`  | 借贷（Base）                      | Base 合约 + 脱锚/赎回风险                                                                                                                                                                                                                  | `CANDIDATE_DOCUMENTED` |
| `USDT0` | HyperEVM、HyperCore Earn          | 已收录 `pyth:hyperevm:999:cfc1303e...`                                                                                                                                                                                                     | `REGISTERED`           |
| `USDS`  | 借贷（Ethereum）                  | Ethereum 合约 + 脱锚幅度                                                                                                                                                                                                                   | `CANDIDATE_DOCUMENTED` |
| `PYUSD` | 借贷（Ethereum）                  | Ethereum 合约 + 发行身份/赎回信息                                                                                                                                                                                                          | `CANDIDATE_DOCUMENTED` |
| `EURC`  | 借贷（Base）、Solana              | 已收录 `pyth:solana:mainnet-beta:76fa8515...`；`EURC/USD` ≠ `EUR/USD`，Base 映射另需登记                                                                                                                                                   | `REGISTERED`           |
| `GHO`   | 借贷（Arbitrum）                  | Arbitrum 合约 + 脱锚幅度                                                                                                                                                                                                                   | `CANDIDATE_DOCUMENTED` |
| `FDUSD` | 借贷                              | 按链合约与发行身份登记                                                                                                                                                                                                                     | `CANDIDATE_DOCUMENTED` |
| `USDG`  | DEX（Robinhood Chain WETH/USDG）  | Robinhood Chain（4663）Chainlink `USDG / USD` 聚合器 `0x61B7e5650328764B076A108EFF5fa7282a1B9aD2`；description/decimals 精确 pin、86400s heartbeat、0.95–1.05 硬边界；已在 Robinhood 路线证据链中使用；本地新增 D1 registry 绑定，尚未发布 | `CANDIDATE_DOCUMENTED` |

### 3.3 股票现货参考价（缺 6 / 共 6；xyz HIP-3）

| 证券                                            | underlying security ID / 交易时段要求                                                           | 核验前置                                                                                                                                          | 状态                     |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `AAPL`、`AMZN`、`TSLA`、`GOOGL`、`NVDA`、`COIN` | 证券现货、HIP-3 ticker、永续 market ID 分开映射；币种、NYSE 交易时段/节假日、更新时间、公司行动 | Alpaca 适配器明确标注商用授权待批、不接生产；CNBC 仅审过指数/商品基准，个股未审；需 session-aware 新鲜度政策（NYSE 日历已在仓库）与发行方赎回约束 | `UNAVAILABLE / DEFERRED` |

> 注：Robinhood Chain Morpho 的 4663 原生 Chainlink 风格聚合器 `RHSPY/RHNVDA/RH-AAPL/USDG` 属该市场的 oracle 参数，不是 xyz HIP-3 个股的独立 USD 基准；该市场按 `telegram-market-expansion-status.md` 保持关闭。

### 3.4 指数与商品基准价（缺 6 / 共 6 + XAU 映射）

| 基准                                                     | 确切映射 / 时段                                                                                                                                                                      | 已验证线索                                                                                                                            | 状态                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `SP500`、`XYZ100`                                        | venue market ID → 确切指数基准、报价币、交易时段；CNBC 1D 分钟 bar 最后收盘价 + 交易所时间戳，120s 时效                                                                              | 2026-12-20 23:36 公共 xyz 目录实测 `SP500` 挂牌未下架；CNBC 两个报价端点本机请求失败，生产可用性未确认                                | `CANDIDATE_DOCUMENTED` |
| `GOLD`→`XAU`、`SILVER`→`XAG`、`CL`→WTI、`BRENTOIL`→Brent | CNBC 前月期货公开报价，60s 时效；带日期的 CME/ICE 休市日历（2026–2027 完整休市日，提前收盘按休市处理，未覆盖年份 unknown 失败关闭）；偏离 >200bps 失败关闭；商品需明确合约与展期规则 | `XAU/USD` 已作为 Pyth Solana 现货参考收录（§二 #12），不可直接充当 HIP-3 `GOLD` 基准；2026-12-20 23:36 公共目录 `BRENTOIL` 挂牌未下架 | `CANDIDATE_DOCUMENTED` |

### 3.5 BTC 包装/托管资产兑换（缺 6 / 共 7）

| 代币                                               | 额外数据要求（底层价 + 兑换率/直接市场价 + 发行/桥接风险）                                                     | 状态                   |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `WBTC`、`cbBTC`、`tBTC`、`BTCB`、`SolvBTC`、`kBTC` | 每个 token 的链/合约地址、桥接或储备/赎回关系、兑换率/折溢价；不得仅按 ticker 视为同一 token；不可只映射成 BTC | `CANDIDATE_DOCUMENTED` |
| `LBTC`                                             | USD 参考价已收录 `pyth:solana:mainnet-beta:8f257aab...`；兑换率/桥接证据仍待补                                 | `REGISTERED`（USD 价） |

### 3.6 ETH 包装/LST/再质押兑换（缺 8 / 共 8）

| 代币                                                                  | 额外数据要求                                                                                            | 状态                   |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------- |
| `WETH`、`cbETH`、`wstETH`、`stETH`、`weETH`、`rETH`、`rsETH`、`ezETH` | 每个合约身份、ETH/USD 参考价、份额兑换率或直接 USD 价、赎回/退出限制与 depeg；WETH 1:1 映射也需按链注册 | `CANDIDATE_DOCUMENTED` |

### 3.7 HYPE 包装/质押兑换（缺 3 / 共 4）

| 代币                         | 额外数据要求                                                                                      | 状态                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------- |
| `WHYPE`、`wstHYPE`、`beHYPE` | 原生 HYPE 与各包装/质押资产分开；HYPE/USD 独立参考价、兑换率/赎回关系与折溢价；质押兑换率不等于 1 | `CANDIDATE_DOCUMENTED` |
| `kHYPE`                      | 已收录 `KHYPE/USD` 与 `KHYPE/HYPE.RR`（§二 #13–14）；`.RR` 不可当作 USD 价                        | `REGISTERED`           |

### 3.8 BNB/XRP/SOL 包装资产兑换（缺 3 / 共 7）

| 代币                     | 额外数据要求                                                                           | 状态                   |
| ------------------------ | -------------------------------------------------------------------------------------- | ---------------------- |
| `WBNB`、`asBNB`、`cbXRP` | 底层币 USD 价 + 合约/mint；LST 兑换率                                                  | `CANDIDATE_DOCUMENTED` |
| `JitoSOL`、`mSOL`        | USD 价已收录（§二 #2、#8），兑换率 `.RR` 已收录（#9–10）；仍需合约/mint 身份与赎回约束 | `REGISTERED`           |
| `jupSOL`                 | 兑换率 `JUPSOL/SOL.RR` 已收录（§二 #6）；USD 价/兑换率证据待补                         | `REGISTERED`（率）     |
| `JLP`                    | USD 价已收录（§二 #5）；NAV、池内底层资产与赎回约束仍待补                              | `REGISTERED`（USD 价） |

### 3.9 Polygon 迁移/LST（缺 4 / 共 4）

| 项                                                    | 额外数据要求                                                                              | 状态                   |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------- |
| `WMATIC`、`MaticX`、`WPOL`、旧 `MATIC`→`POL` 迁移映射 | chain + contract、POL/MATIC 映射与生效状态；MaticX 单独兑换率；旧符号不得造成错误资产合并 | `CANDIDATE_DOCUMENTED` |

---

## 四、补齐缺项：协议状态、市场参数与执行报价 Feed（EVIDENCE_ONLY / 场景证据链）

以下类别**不属于 D1 价格 registry 的采集对象**，按场景各自证据链登记；只有被具体场景规则实际读取的字段标为 verdict 输入。

### 4.1 借贷部署状态 Feed（27 个协议，7 条链）

| 网络           | 部署（逐项登记 reserve/market）                                 | 已有证据路径 / 状态                                                                                                                                                                                                 |
| -------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ethereum（3）  | Aave V3、SparkLend、Morpho Blue                                 | Aave V3 WETH/USDC 与 SparkLend WETH/USDC 为证据回放试点；Morpho Blue `morpho-blue-ethereum` 候选（32 字节 market ID、固定区块 `idToMarketParams`/`market`，oracle UNAVAILABLE，仅 CAUTION）                         |
| Solana（3）    | Kamino Lend、Jupiter Lend Earn、Jupiter Lend Borrow             | Kamino Main USDC（仅供给）证据回放试点；`jupiter-lend-earn-solana`（USDC/WSOL/USDT reserve，`assetMint`）、`jupiter-lend-borrow-solana`（vault 1 WSOL/USDC、vault 4 JupSOL/WSOL，`vaultId`），900s 时效，仅 CAUTION |
| Base（6）      | Aave V3、Morpho Blue、Compound V3、Moonwell、Euler V2、Fluid T1 | 其余组合按情景金额输入                                                                                                                                                                                              |
| Polygon（2）   | Aave V3、Morpho Blue                                            | 同上                                                                                                                                                                                                                |
| Arbitrum（6）  | Aave V3、Compound V3、Morpho Blue、Euler V2、Dolomite、Fluid T1 | 同上                                                                                                                                                                                                                |
| BNB Chain（3） | Aave V3、Venus Core、Lista Moolah                               | 同上                                                                                                                                                                                                                |
| HyperEVM（4）  | Morpho Blue、Euler V2、HyperLend Core、HyperCore Earn           | HyperCore Earn（HYPE asset 150）候选：Info API `borrowLendReserveState` + HyperEVM pinned block L1 precompile `0x...0812`；oracle 1e6、supply 1e8 定点；120s 区块新鲜度；仅 CAUTION，**不可复用 HyperEVM 地址**     |

**每条 reserve/market 必须登记：** collateral/debt token、oracle、LTV/LLTV、清算阈值、利率/利用率、供借 caps、暂停状态、区块高度；数值与资产价格分开记录。→ `EVIDENCE_ONLY`（具体场景规则读取的字段标 verdict 输入）

### 4.2 借贷账户仓位 / 情景计算 Feed

所有已支持的公开仓位读取入口与用户提供的 what-if 情景：用户/账户、collateral/debt 数量、应计利息、读取 block/slot、用户假设与模拟结果；明确区分链上事实与情景参数。→ `EVIDENCE_ONLY`（非 provider 采集类）

### 4.3 永续合约 Feed（4 个 venue）

| Venue                           | 市场键                                                                                                 | 精确身份 / 独立基准 / 时效                                                                                                                                                                        | 状态                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Hyperliquid 主网                | `BTC`、`ETH`、`SOL`、`XRP`、`DOGE`、`PEPE`、`HYPE`                                                     | 真实 perp market ID、mark/index、独立 Coinbase exchange ticker 基准；HYPE 仅在新鲜独立 CoinGecko HYPE-USD 参考可用时开放；funding/周期、OI、盘口深度、保证金/最大杠杆、交易状态/时间              | `CANDIDATE_DOCUMENTED`（SOURCE_REPORTED → 门控后 CAUTION） |
| xyz HIP-3                       | `AAPL`、`AMZN`、`TSLA`、`GOOGL`、`NVDA`、`COIN`；`SP500`、`XYZ100`、`GOLD`、`SILVER`、`CL`、`BRENTOIL` | 逐 HIP-3 market ID 绑定；见 §3.3–3.4 基准与交易时段；单笔名义上限 25 万美元                                                                                                                       | `CANDIDATE_DOCUMENTED`                                     |
| Aster Futures（BNB Chain）      | `BTC`、`ETH`、`SOL`、`XRP`、`DOGE`、`PEPE`、`HYPE`                                                     | `exchangeInfo` 真实 symbol/状态/精度、mark/index、funding interval、OI、depth、quote/margin asset、杠杆限制与时间戳；须按公开 Futures API 与当前 market metadata 注册，不能静态假定只支持 BTC/ETH | `CANDIDATE_DOCUMENTED`                                     |
| Lighter Core（USDC 保证金实例） | `BTC`（market ID 1）、`ETH`（market ID 0）                                                             | 实例/网络 ID、market ID、index/mark、funding/OI、公开 `bids`/`asks` 与聚合深度、quote/margin asset、保证金/杠杆、状态和来源时间；独立解析该实例 schema，不能跨实例合并同名市场                    | `CANDIDATE_DOCUMENTED`                                     |

### 4.4 单链 AMM DEX 路由 Feed（15 条单池路线）

| #   | 网络 / 路由                | 交易对                         | 精确身份线索                                                                                                                                                                                                                                                             | 状态                               |
| --- | -------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| 1   | Ethereum Uniswap V3        | USDC/WETH（0.3%）              | profile `ethereum-uniswap-v3-usdc-weth-3000`；quoter `ETHEREUM_UNISWAP_V3_QUOTER_V2 = 0x61FFe014ba17989E743c5f6cB21fF9697530b21E`                                                                                                                                        | `EVIDENCE_ONLY`（CAUTION）         |
| 2   | Ethereum Uniswap V3        | USDC/USDT（0.01%）             | profile `ethereum-uniswap-v3-usdc-usdt-100`                                                                                                                                                                                                                              | `EVIDENCE_ONLY`（CAUTION）         |
| 3   | Arbitrum Uniswap V3        | WETH/USDC（0.05%）             | profile `arbitrum-uniswap-v3-weth-usdc-500`                                                                                                                                                                                                                              | `EVIDENCE_ONLY`（CAUTION）         |
| 4   | Base Aerodrome             | WETH/USDC                      | 精确池地址与 fee tier 待逐项 pin                                                                                                                                                                                                                                         | `EVIDENCE_ONLY`                    |
| 5   | Base Aerodrome             | USDC/USDT                      | 同上                                                                                                                                                                                                                                                                     | `EVIDENCE_ONLY`                    |
| 6   | Base Uniswap               | WETH/USDC                      | 同上                                                                                                                                                                                                                                                                     | `EVIDENCE_ONLY`                    |
| 7   | Base Uniswap V3            | WETH/USDC（0.05%）             | 同上                                                                                                                                                                                                                                                                     | `EVIDENCE_ONLY`                    |
| 8   | Base PancakeSwap           | USDC/USDT                      | 同上                                                                                                                                                                                                                                                                     | `EVIDENCE_ONLY`                    |
| 9   | Base Uniswap V3            | USDC/cbBTC（0.05%）            | profile `base-uniswap-v3-usdc-cbbtc-500`                                                                                                                                                                                                                                 | `EVIDENCE_ONLY`（CAUTION）         |
| 10  | BNB PancakeSwap            | USDT/USDC                      | 精确池地址与 fee tier 待逐项 pin                                                                                                                                                                                                                                         | `EVIDENCE_ONLY`                    |
| 11  | BNB PancakeSwap            | USDT/WBNB                      | 同上                                                                                                                                                                                                                                                                     | `EVIDENCE_ONLY`                    |
| 12  | BNB PancakeSwap V3         | USDT/BTCB（0.05%）             | profile `bnb-pancakeswap-v3-usdt-btcb-500`                                                                                                                                                                                                                               | `EVIDENCE_ONLY`（CAUTION）         |
| 13  | HyperEVM HyperSwap         | WHYPE/USDC（0.05%）            | 精确池地址与 fee tier 待逐项 pin                                                                                                                                                                                                                                         | `EVIDENCE_ONLY`                    |
| 14  | Robinhood Chain Uniswap V3 | WETH/USDG（0.01%，chain 4663） | profile `robinhood-uniswap-v3-weth-usdg-100`，池 `0x52e65b17fb6e5ba00ed806f37afcd2daa50271ca`（WETH token0 / USDG token1，2026-12-20 块 142411948 固化）；ETH/USD 走 oracle-consensus、USDG/USD 走 §3.2 Chainlink 聚合器；偏离门限 150bps；生产探针 run 50639869351 通过 | `EVIDENCE_ONLY`（CAUTION，已开放） |
| 15  | Solana Jupiter             | SOL/USDC                       | program/pool ID、quote、TWAP、池深、slippage 待逐项 pin；只用于报价、不提交交易                                                                                                                                                                                          | `EVIDENCE_ONLY`                    |

**每条 route 必须登记：** router/pool/program ID、exact input/output、fee tier、quote、TWAP、池深、impact/slippage、minimum output、block/slot 与 quote age。资产价格 Feed 不能替代池级 quote/TWAP，也不能把一个池子的价格扩展到未审查交易对。

### 4.5 身份、消费与时效元数据（适用于上述每条 Feed）

逐条登记：provider/source、consumer 场景/模块、用途类别、是否进入 verdict、原始记录、精确 asset/market/pool ID、quote currency/decimals、block/slot/server timestamp、采集时间、source heartbeat、按 Feed 配置的最大年龄与缺数策略、市场时段、源独立性、错误/暂停状态。目录同步、审计证据与运行时决策采用不同 cadence，不继承同一 freshness 承诺。

---

## 五、汇总与审核队列

| 类别                      | 储备计划要求            | 已收录（D1 allowlist，Chainlink + Pyth）                                                                                          | 仍待审核 / 不可用                                                                   |
| ------------------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| 加密资产 USD 参考价       | 15                      | 15 在至少一条已部署链上有精确 USD 价（BTC/ETH/SOL/BNB/HYPE/XRP/DOGE/PEPE/ARB/LINK/AAVE/AERO/CAKE/ASTER/POL；Pyth 另补 SOL、HYPE） | 各链覆盖仍按 active registry，缺失链/venue 不推断                                   |
| 稳定币 USD 参考价         | 11                      | 9（USDC、USDT、DAI、USDe、USDT0、USDS、PYUSD、EURC、FDUSD、USDG 中有 Chainlink 精确源的 9 项；USDT0 仅 Pyth HyperEVM）            | BTCB 包装关系、USDT0 的多链映射                                                     |
| 股票现货参考价（HIP-3）   | 6                       | Chainlink 链上个股参考价（AAPL/AMZN/TSLA/GOOGL/NVDA/COIN）已按链收录；**不等同 HIP-3 独立基准**                                   | 6 个 HIP-3 独立基准仍 `UNAVAILABLE / DEFERRED`（商用授权/独立基准未决）             |
| 指数与商品基准价（HIP-3） | 6 + XAU 映射            | XAU/XAG/WTI 精确 Chainlink 源 + Pyth `XAU/USD` 现货参考                                                                           | SP500、XYZ100、BRENTOIL 的 CNBC 基准仍按 venue 证据链审核                           |
| BTC 包装/托管兑换         | 7                       | WBTC、CBBTC、TBTC、LBTC 已有精确 USD 价                                                                                           | BTCB、SolvBTC、kBTC 已有兑换率或池级参考；各资产储备/赎回证据仍需补充               |
| ETH 包装/LST/再质押兑换   | 8                       | CBETH、WSTETH、STETH 已有精确 USD 价；WETH 按共识别名映射 ETH                                                                     | WEETH、RETH 有池级参考，RSETH、EZETH、WSTETH 有部分链兑换率；其余链与退出限制待核实 |
| HYPE 包装/质押兑换        | 4                       | KHYPE（Pyth + Chainlink）、HYPE 系已有精确源                                                                                      | wstHYPE、beHYPE 已有部分链兑换率；WHYPE 身份映射与退出限制待核实                    |
| BNB/XRP/SOL 包装资产兑换  | 7                       | JitoSOL、mSOL、jupSOL（率）、JLP、CBXRP、JITOSOL 已有精确源                                                                       | WBNB 按共识别名映射 BNB、asBNB 已有池级参考；JLP NAV/赎回约束待补                   |
| Polygon 迁移/LST          | 4                       | POL、MATICX 已有精确源（MATICX 为计算估值）                                                                                       | WMATIC、WPOL 与 MATIC→POL 迁移生效状态                                              |
| 借贷部署状态              | 27 协议 / 7 链          | 0（非 D1 价格 registry）                                                                                                          | 27（按场景证据链审核）                                                              |
| 永续 venue                | 4 venue / 12+7+7+2 市场 | 0（非 D1 价格 registry）                                                                                                          | 4 venue                                                                             |
| DEX 单池路线              | 15                      | 0（非 D1 价格 registry）                                                                                                          | 15（6 条 CAUTION + Robinhood 已开放）                                               |

**当前状态（2026-12-23 实施后）：**

1. **P0 精确 USD 参考价缺口已闭合**：Ethereum / Base / Arbitrum / BNB / Polygon / HyperEVM 的 `BTC`、`ETH`、`USDC`、`USDT`、`WETH`、`WBTC`、`CBBTC`、`SOL`、`BNB`、`HYPE` 等已有精确 Chainlink 代理地址与链上新鲜度校验，按每小时 forward-only 发布进入 D1。此前 Pyth-only 版本为 15 条活跃行。
2. **2026-12-23 第二轮扩展（owner 授权「参照旧架构补充可获得的数据」）**：新增 6 个已验证 provider source 全部并入同一 forward-only registry——Chainlink Solana（RDD OCR2 Transmissions 原始账户解码）、Band（reviewed-signal 交集）、DIA（pinned `assetQuotation`）、Supra（DORA `get_proof` OracleProofV2 解码）、Flare（FTSOv2 `getFeedById`）、API3（communal `Api3ReaderProxyV1` 批量 `read()`）。全部经 `forwardOnlyEvidenceBundle` 共享有界证据路径：字节上限、429 重试、逐请求原始响应字节留档、safe-ID 校验。生产回执（2026-12-23 08:08 UTC，`d1-feed-registry-publish.yml` run `51282893853`）：**`row_count=274`、`excluded_count=53`、`activated=true`、`hourly_written=5`、`version=v1-1798013287205-ccafccc4...`；生产 SHA `016e8bb3`**。manifest 8 个 provider 完整，其余 5 家保持 `omitted:source_not_verified`。四场景 Telegram 人工回测仍为 NOT RUN，以真实评估为准。
3. **2026-12-23 第三轮扩展后**：生产 registry 已含 WINkLink Tron 5 条（BTC/ETH/WBTC/USDT/USDC 官方聚合器）与 Reflector Stellar 9 条（BTC/ETH/SOL/XRP/LINK/UNI/USDT/USDC/EURC），与既有 provider 交叉一致（如 WinkLink BTC ≈ Reflector BTC ≈ $47.3k）。最新生产回执见上方第三轮扩展段。
4. **维持严格白名单**：新增 feed 必须先写入本清单与 `reviewedFeedCatalog.ts` 的储备计划集合，owner 审核后再发布；不按 ticker 推断、不扩 provider。
5. **剩余场景证据链**：协议状态、永续 venue 与 DEX 执行报价仍按各自场景规则消费。当前本地实现将已核验的兑换率和部分池级参考加入 registry，保留单位及非独立价格标记。

**明确不做：** 不按 ticker 扩 `DOCUMENTED_PYTH_*_ALIASES`；不恢复 Turso / 旧 Supabase `oracle_feeds` / `feedDiscovery` 等已退役路径；不把 `.RR` 兑换率当 USD 价；不把 Chainlink/Pyth 个股或 `XAU/USD` 直接当 HIP-3 独立基准；不把池报价扩展到未审查交易对；不为无法获取或商用授权未批的来源开启生产采集。

## 2026-12-24 兑换率候选审核记录

本次按用户补齐可获取 Feed 的授权，登记以下 Chainlink 标准代理。2026-12-24 通过公开 RPC 读取了 description、decimals 和最新轮次。上线后仍按既有发布任务逐次校验时效。

| 网络      | 原始兑换率                     | 代理地址                                     | decimals | 来源与用途                                                                                                                              |
| --------- | ------------------------------ | -------------------------------------------- | -------: | --------------------------------------------------------------------------------------------------------------------------------------- |
| Arbitrum  | ezETH / ETH Exchange Rate      | `0x989a480b6054389075CBCdC385C18CfB6FC08186` |       18 | [Chainlink 官方目录](https://docs.chain.link/data-feeds/price-feeds/addresses?network=arbitrum&search=EZETH)，兑换率                    |
| Base      | rsETH / ETH Exchange Rate      | `0x99DAf760d2CFB770cc17e883dF45454FE421616b` |       18 | [Chainlink 官方目录](https://docs.chain.link/data-feeds/price-feeds/addresses?network=base&search=RSETH)，兑换率                        |
| Ethereum  | solvBTC / BTC                  | `0x936B31C428C29713343E05D631e69304f5cF5f49` |        8 | [Solv 官方地址](https://docs.solv.finance/developer-guide/other-components/price-oracles)，兑换率                                       |
| BNB Chain | solvBTC / BTC                  | `0xf93b9B23c46331704EC550c24CB4110975057863` |        8 | 同上                                                                                                                                    |
| HyperEVM  | WSTHYPE / STHYPE Exchange Rate | `0x693B36686C9296b45789b74De588B7fdF4d3257c` |       18 | [Chainlink 官方目录](https://docs.chain.link/data-feeds/price-feeds/addresses?network=hyperevm&page=1&search=HYPE&showSvr=true)，兑换率 |
| HyperEVM  | BEHYPE / HYPE Exchange Rate    | `0xcAED794504b747629BE4E96463D61DF7B62D52be` |       18 | 同上                                                                                                                                    |

采集器复用同链本批已验证的 USD 底层价格，在兑换率行的 `derivedUsdReference` 中记录派生估值、两侧更新时间和有效期。该估值标记为非独立价格证据。缺少同链底层价时不生成，例如 wstHYPE 还需要 stHYPE 的 USD 价格。此信息随现有发布任务生成，不增加 RPC 请求。

注册为明确标注单位的 reference-rate。兑换率需与对应底层 USD 价组合，并保留市场折溢价与赎回约束；尚未作为独立 USD 市场价启用。未知的 Solv 与 rsETH heartbeat 使用现有默认窗口，须待官方参数确认。Base 的 SolvBTC 代理本次未读到有效结果，暂不登记。

Pyth 官方目录中 EZETH、RSETH、SOLVBTC、KBTC 及若干兑换率有 ID，2026-12-24 查询 Solana shard 0 未找到对应账户，暂不按已部署 Feed 登记。JUPSOL/SOL.RR 已在原有清单中。指数与 Brent 的 Pyth 产品须与 xyz 实际基准、交易时段及授权核对后再启用。

### 本轮补充（2026-12-24）

Pyth 的 JUPSOL/SOL.RR、JITOSOL/SOL.RR、MSOL/SOL.RR 和 KHYPE/HYPE.RR 在同网络底层 USD 报价同时有效时，随现有采集记录派生 USD 估值、两个更新时间及有效期。派生值不计作独立价格票；缺少或过期的底层报价不会生成派生值。无需增加 RPC 请求。

[Binance Oracle BTCB/USD](https://oracle.binance.com/data-feeds/detail/bsc/BTCB-USD) 与 [asBNB/USD](https://oracle.binance.com/data-feeds/detail/bsc/asBNB-USD) 注册表可读取，实测适配器更新时间分别为 2026-10-14 07:46:07 UTC 和 2026-10-14 05:08:18 UTC。按 2026-12-24 采集时间均已过期，暂未纳入有效报价。该 asBNB 注册表基础地址 `0x5816f1df13d8075D83F7350ad3322B17B15D7e0C` 与计划中的 Aster asBNB `0x77734e70b6E88b4d82fE632a168EDf6e700912b6` 不一致，不能采用。kBTC 未在该注册表查到；需另找可验证的独立报价或明确的协议兑换率证据。

Polygon MaticX 的 Chainlink 目录代理 `0x5d37E4b374E6907de8Fc7fb33EE3b0af403C7403` 在 2026-12-24 06:32:10 UTC 更新，链上描述为 `Calculated MaticX / USD`。已补充该描述的精确匹配，登记为 calculated-price，保留估值证据并排除独立市场价格观察。该计算价不能证明二级市场折溢价。Chainlink 已停止此类报价的定时更新，仍按其 heartbeat 和实际更新时间判定新鲜度。

Ethereum wstETH 的 Chainlink 计算价代理 `0x164b276057258d81941e97B0a900D4C7B358bCe0` 实测于 2026-12-24 05:53:47 UTC 更新，描述为 `wstETH / USD Calculated`。已按精确代理修正匹配，同样仅作为计算估值。Optimism 的 `WEETH / USD Exchange Rate` 代理读数约 1.11，报价单位与目录名称存在疑点，仍不作为 USD 市场价启用。

### 追加来源（2026-12-24）

[Lido 官方部署清单](https://docs.lido.fi/deployed-contracts/#-price-feeds)列出的 Chainlink wstETH/stETH 兑换率已登记至 Base、Arbitrum、Optimism、BNB 四链。分别验证了链上描述、18 位精度和最新时间（2026-12-23 12:22 UTC 左右）。更新时间仍按每次采集校验。Arbitrum、Optimism 同批存在 stETH/USD 时可生成非独立派生估值；Base、BNB 缺少同链底层价时仅保留兑换率。

### 池级市场参考（2026-12-24）

新增 `twap-token` 的 30 分钟 V3 观测，按链批量读取并固定区块，校验工厂、币种顺序、费率及有效流动性。

| 交易对     | 网络     | 池                                                                                                          |
| ---------- | -------- | ----------------------------------------------------------------------------------------------------------- |
| BTCB/USDT  | BNB      | [PancakeSwap V3](https://pancakeswap.finance/liquidity/pool/bsc/0x46cf1cf8c69595804ba91dfdd8d6b960c9b0a7c4) |
| asBNB/WBNB | BNB      | [PancakeSwap V3](https://bscscan.com/address/0xfea53d45d42ece16ad1ec76d93e7e80237c64a55)                    |
| kBTC/WBTC  | Ethereum | [Uniswap V3](https://www.geckoterminal.com/eth/pools/0x64869c8d4b7c5a6a2f102c9fceea7f7de846b672)            |
| weETH/WETH | Ethereum | [Uniswap V3](https://etherscan.io/address/0x7A415B19932c0105c82FDB6b720bb01B0CC2CAe3)                       |
| rETH/WETH  | Ethereum | [Uniswap V3](https://etherscan.io/address/0x553e9C493678d8606d6a5ba284643dB2110Df823)                       |

池价以交易对计价，不直接当作 USD。存在新鲜同链 Chainlink 底层报价时生成派生 USD 参考，WBNB、WETH 分别使用明确的 BNB、ETH 包装映射。所有派生值均不计独立价格票。流动性原始值与窗口调和流动性随证据记录，仍需按用途评估池深及折溢价。kBTC 缺少同链 WBTC/USD 时仅保留池级比率。[Kraken 说明](https://www.kraken.com/kbtc)另提供有条件的 1:1 兑换关系。

2026-12-24 公共数据中 ezETH/WETH 与 rsETH/WETH 的候选 V3 池流动性很低，未选作市场参考；已登记的发行方兑换率另行保留。

本地采集器实测 5 个池均可读取 30 分钟观测。池级数据随现有每小时任务采集，派生 USD 参考有效期最长为区块时间后 120 秒，过期后需重新采集，不能保证整小时可用。上述改动尚未发布。

### Robinhood Chain USDG（2026-12-24）

[Chainlink Robinhood 目录](https://reference-data-directory.vercel.app/feeds-robinhood-mainnet.json)列出的 USDG/USD 代理已加入本地采集清单。链 ID 4663、描述、8 位精度及最新轮次已通过公开 RPC 核实。沿用路线已有的 86400 秒最大年龄；脱锚时仍保留实际报价供分析。

### Chainlink 补充交易对（2026-12-24）

通过各链公开目录与 RPC 核实 25 条额外交易对的描述、精度和更新时间。市场交易对与协议兑换率分开标记，均保留原始报价单位，不计为独立 USD 价格票。存在同链有效底层 USD 价时生成派生估值。

| 网络     | 新增交易对                                                | 目录                                                                                            |
| -------- | --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Ethereum | rsETH、ezETH、weETH、cbETH、stETH、rETH / ETH；LBTC / BTC | [Chainlink](https://reference-data-directory.vercel.app/feeds-mainnet.json)                     |
| Optimism | cbETH、rETH、weETH / ETH                                  | [Chainlink](https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-optimism-1.json) |
| BNB      | ezETH / ETH、LBTC / BTC                                   | [Chainlink](https://reference-data-directory.vercel.app/feeds-bsc-mainnet.json)                 |
| Polygon  | MaticX / POL、cbETH / ETH                                 | [Chainlink](https://reference-data-directory.vercel.app/feeds-matic-mainnet.json)               |
| Base     | rETH、ezETH、cbETH、weETH / ETH；LBTC / BTC               | [Chainlink](https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-base-1.json)     |
| Arbitrum | rETH、cbETH、weETH、rsETH / ETH；LBTC、tBTC / BTC         | [Chainlink](https://reference-data-directory.vercel.app/feeds-ethereum-mainnet-arbitrum-1.json) |

这些交易对不证明资产可立即赎回。实际活跃状态仍取决于每次采集的描述、精度和轮次时效校验。新增项目尚未发布。

### HIP-3 外部参考补充（2026-12-24）

- AAPL、AMZN、TSLA、GOOGL、NVDA、COIN 接入 [Chainlink BNB 目录](https://reference-data-directory.vercel.app/feeds-bsc-mainnet.json)的精确现货 Feed。HIP-3 守卫返回 `externalSpotReference`，保留代理、轮次响应、更新时间和时段状态。仅在美股常规交易时段且报价不超过 300 秒时计算偏差，结果仅供辅助核对，不改变 verdict。链上 Feed 实测能读取，休市或长时间未更新时不会产生有效偏差。
- GOLD、SILVER 使用 [Chainlink Ethereum 目录](https://reference-data-directory.vercel.app/feeds-mainnet.json)的 XAU/USD、XAG/USD 现货，匹配 [trade[XYZ] 官方规格](https://docs.trade.xyz/perpetuals/specifications-and-schedules/specification-index/)。参考价必须满足原有 60 秒时效；链上按偏差或 heartbeat 更新，故不保证持续可用。
- XYZ100 为 trade[XYZ] 自有指数。暂停以 Nasdaq-100 充当其独立基准。CL、BRENTOIL 的连续近月行情无法证明与 [官方展期权重](https://docs.trade.xyz/perpetuals/specifications-and-schedules/roll-schedules/)一致，当前不再将其作为通过核验的基准，待接入逐合约报价与展期计算。
