# Insight Feed 收录清单（reviewed Feed document）

**建立日期：** 2026-12-23（Asia/Shanghai）
**依据：** `~/Desktop/Insight-feed-reserve-plan.md`（2026-12-17 整理，2026-12-21 按已接入范围更新；借贷 27 个协议 / 永续 4 个 venue / DEX 15 条单池路线）；`AGENTS.md` "Feed registry policy (D1-only, forward-only)"；`README.md` Coverage 段；`docs/operations/telegram-market-expansion-status.md`；`src/lib/oracles/services/feedDiscovery/pythForwardOnlyFeedRegistrySource.ts`。
**定位：** 本文件是 `AGENTS.md` 要求的「reviewed Feed document」，承载「进文档 → owner 审核 → 入 D1 registry」流程的**文档与审核基准**。列出储备计划要求的全部 Feed、已通过 owner 审核并进入 D1 publisher 的精确键，以及剩余缺项的状态与核验要求。

**2026-12-23 实施更新（owner 授权「真正补齐缺口、只维护这些需要的 feed」）：** 已在 `src/lib/oracles/constants/reviewedFeedCatalog.ts` 把储备计划要求的 `(chainId, USD base)` 精确集合固化为 Chainlink allowlist（8 条 EVM 部署链：6 条业务部署链 + Optimism/Avalanche 独立跨链参考、200 个来自版本化 `chainlinkCatalog.json` 的精确代理地址），并由 `chainlinkForwardOnlyFeedRegistrySource.ts` 逐条验证 `description()`、`decimals()`、`latestRoundData()` 新鲜度后，与 Pyth 16 条一起经 `publishReviewedFeedRegistry()` 合并发布到 D1。集合严格等于「Feed 文档要求的集合」，不收录 `ADA/AVAX/BCH/COMP/CRV/MKR/SNX` 等计划外 ticker。

**2026-12-23 第二轮扩展（owner 授权「参照旧架构补充可获得的数据」）：** 新增 6 个已验证 provider source（Chainlink Solana、Band、DIA、Supra、Flare、API3），全部并入同一 forward-only registry，见下方「当前状态」第 2 条；`chainlinkSolanaOnChainService` 的 legacy 验证目录（RDD OCR2）复用为 Chainlink Solana 精确身份源。

**2026-12-23 第三轮扩展（owner 授权「继续找更多可获得的 oracle 数据」）：** 新增 2 个已验证 provider source——WINkLink Tron（官方 mainnet 聚合器地址，`triggerconstantcontract` `latestRoundData()`，顺序节流 + 有界退避应对 trongrid 信用暂停）与 Reflector Stellar pubnet（SEP-40 `lastprice()`，asset ScVal 取自合约自身 `assets()`，绝不 trap；SDK 解析 + 序列化证据窗口）。生产回执（2026-12-23 09:02 UTC，`d1-feed-registry-publish.yml` run `51293446407`）：**`row_count=288`、`excluded_count=52`、`activated=true`、`hourly_written=5`、`version=v1-1798016751846-06e0f6e2...`；生产 SHA `767916d1`**。manifest 9 个 provider ID 完整（chainlink 覆盖 EVM+Solana 两个 source），其余 4 家（`stork`/`redstone`/`twap`/`twap-token`）按边界段列明原因保持 `omitted:source_not_verified`。

**2026-12-23 第四轮：剩余缺项收尾核对（无新增 source，只更新文档与审核状态）：** 按当前 `resolveReviewedChainlinkFeeds()` 与各 provider collector 的实测输出，把 §三 中已由 D1 registry 覆盖的资产状态更新为 `REGISTERED`（注明 provider / 链），并核对仍不可获取的项：`RSETH/USD`、`WSTHYPE/STHYPE.RR` 在 Pyth HyperEVM 上已过期（2025-02 / 2026-10 后无更新），`BEHYPE/HYPE.RR`、`SOLVBTC/BTC.RR` 在 HyperEVM `getPriceUnsafe` revert；Pyth Hermes 无 `EZETH/USD`、`asBNB/USD`、`kBTC/USD`、`BTCB/USD`、`WMATIC/USD`、`WPOL/USD`、`WBNB/USD`、`WHYPE/USD` 条目；CNBC 报价端点本机仍返回 `Access Denied`（Akamai）。以上保持 `CANDIDATE_DOCUMENTED` / fail-closed，不按 ticker 猜地址或新增未审源。

**2026-12-23 第五轮（owner 授权「feed 数据想尽办法，pyth 不行就找别的预言机数据去补齐，不要被限制」）：** 新增 55 条 Chainlink 兑换率/包装资产参考率聚合器（`reviewedChainlinkRateFeedCatalog.ts`，8 条 EVM 链上精确 `(chainId, proxyAddress)`，`quote` 为 ETH/BTC/STETH/EETH/HYPE/STHYPE/SOL 而非 USD），覆盖 `RSETH/ETH`、`EZETH/ETH`、`SOLVBTC/BTC`、`LBTC/BTC`、`WBTC/BTC`、`TBTC/BTC`、`CBETH/ETH`、`WSTETH/ETH`、`WSTETH/STETH`、`STETH/ETH`、`WEETH/ETH`、`WEETH/EETH`、`RETH/ETH`、`WSTHYPE/STHYPE`、`BEHYPE/HYPE`、`KHYPE/HYPE`、`JITOSOL/SOL`。每条均按 RDD 2026-12-23 快照固定代理地址并**逐字固定链上 `description()`**（如 `wstETH-stETH Exchange Rate`），`decimals()` 与 `latestRoundData()` 时效门控与 USD 行一致；行投影为 `${base}/${quote}`、`category=reference-rate`、`source=chainlink-reviewed-rate-aggregator`，**绝不冒充 USD 价**。已排除描述与计价不一致的 Optimism `BEHYPE / USD Exchange Rate`（答案实为 HYPE 比率）、不同资产的 Arbitrum `StaFi Staked ETH rETH`、以及答案实为 wstETH/stETH 的 Base `wstETH-ETH Exchange Rate`。生产回执（2026-12-23 11:08 UTC，`d1-feed-registry-publish.yml` run `51316891435`）：**`row_count=344`、`excluded_count=51`、`provider_count=13`、`activated=true`、`hourly_written=5`、`version=v1-1798024100407-6d2aa272...`；生产 SHA `6d2aa272`**；本地 dry-run 55/55 条 rate feed 全部活跃（231 active = 176 USD + 55 rate）。

**2026-12-23 第六轮（跨 provider 独立核验补齐）：** 新增 Pyth Core EVM 8 条精确 feed（`pythEvmCore.ts`，Ethereum 5 条 + Optimism 2 条 + Arbitrum 1 条；固定 32 字节 feed ID、Pyth Core 合约地址，逐链 `eth_chainId` 校验与 `getPriceUnsafe` 新鲜度门控）与 DIA pinned `assetQuotation` 18 个储备计划资产（`WSTETH`、`CBETH`、`RETH`、`WEETH`、`RSETH`、`CBBTC`、`LBTC`、`KBTC`、`USDE`、`USDS`、`PYUSD`、`GHO`、`EURC`、`USDG`、`AERO`、`ASTER`、`JITOSOL`、`MSOL`），用作高风险标的的独立来源交叉校验。DIA 仍按 900s 时效门控，探测时 `KBTC`（约 47 分钟未更新）等可能被排除为 `stale_or_unusable`，仅新鲜行进入 D1 active rows，过期一律 fail-closed。生产回执（2026-12-23 12:05 UTC，`d1-feed-registry-publish.yml` run `51327526173`）：**`row_count=345`、`excluded_count=76`、`provider_count=13`、`activated=true`、`hourly_written=5`、`version=v1-1798027545353-f991844890dfc49c2e506c2b9614be081b5c7f3100e30b837687d1cbc2c1dc38`；生产 SHA `15e962e5`**。首次 11:57 UTC 的 run `51326266559` 在发布阶段失败（`publish-failed`，未激活）；12:03 UTC 重试 run `51327526173` 成功激活。实际活跃行数以 D1 `feed_registry_rows` 与当次时效门控为准。

> **重要边界：** 登记在本清单 ≠ 已启用、≠ 已进入 verdict、≠ 已进入 Telegram allowlist。当前 D1 publisher 实现 10 个 forward-only source（Chainlink EVM、Chainlink Solana、Pyth Solana/HyperEVM、Band、DIA、Supra、Flare、API3、WINkLink Tron、Reflector Stellar pubnet），其余 4 家 provider（`stork`：官方 registry 的 USD 现货 feed 未推送到任何已审链；`redstone`：认证网关需要 `REDSTONE_GATEWAY_API_KEY`，未配置；`twap` / `twap-token`：Uniswap V3 池 TWAP 属派生价且依赖其他 provider 的 USD 价换算，非独立基准）在快照中均为 `omitted:source_not_verified`。任何未收录 feed 按 `AGENTS.md` fail-closed。不得按 ticker 猜合约、market ID、pool ID 或 provider；不得为消费方开代码级旁路。按 2026-12-21 00:43 CST 决定，无法获取或缺少精确身份证据的条目记 `UNAVAILABLE / DEFERRED`，保留文档说明，不进入本阶段采集。

---

## 一、登记键与状态定义

每条 Feed 以复合键登记，不以 symbol 单独识别：

`场景 + 协议/venue + chain/network + assetId/contract 或 marketId + quoteCurrency + provider/source + decimals + heartbeat/freshness + conversion rule + market hours`

| 状态                     | 含义                                                                                                                                        | 是否进入 D1 registry |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `REGISTERED`             | 已在 reviewed allowlist（Pyth feed ID / Chainlink 精确代理 / 其他 provider pinned 身份）中；运行时是否活跃仍取决于 publisher 当次抓取新鲜度 | 是                   |
| `CANDIDATE_DOCUMENTED`   | 储备计划要求、消费场景明确，但缺精确身份 / provider 源 / 消费绑定或 owner 审核                                                              | 否，待审核与源实现   |
| `EVIDENCE_ONLY`          | 目录发现、池报价、协议状态、审计证据类；不是 D1 价格 registry 的采集对象                                                                    | 否，按场景证据链管理 |
| `UNAVAILABLE / DEFERRED` | 已核实不可获取、商用授权未批或按 2026-12-21 决定退出本阶段；保留文档说明                                                                    | 否                   |

**用途分类**（沿用储备计划 §二）：`决策输入` / `独立核验与审计证据` / `目录发现`。只有被具体场景规则实际读取的字段标为 verdict 输入；`独立核验与审计证据` 中仅作说明或留档者标 evidence-only。

---

## 二、已收录 Feed（D1 registry allowlist）

### 2.1 Chainlink AggregatorV3（200 个精确 `(chainId, proxyAddress)`）

`reviewedFeedCatalog.ts` 按储备计划的资产清单 × 8 条 EVM 部署链（6 条业务部署链 + Optimism/Avalanche 独立跨链参考），从版本化 `chainlinkCatalog.json`（version 2026-11-08）解析出 200 个精确 USD 代理地址，仅收录与该集合相交的条目：

| 链（chainId）      | 条目数 | 覆盖的储备计划资产                                                                                                                                                                                                  |
| ------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ethereum（1）      | 26     | AAVE、ARB、BNB、BTC、CBBTC、DAI、ETH、EURC、FDUSD、GHO、GOOGL、LINK、NVDA、PYUSD、SOL、STETH、TBTC、TSLA、USDC、USDE、USDG、USDS、USDT、WSTETH、XAG、XAU                                                            |
| Optimism（10）     | 30     | AAPL、AAVE、AMZN、ARB、BNB、BTC、DAI、DOGE、ETH、EURC、GHO、GOOGL、HYPE、LINK、NVDA、PEPE、POL、SOL、STETH、TBTC、TSLA、USDC、USDE、USDT、WBTC、WEETH、WSTETH、XAG、XAU、XRP                                        |
| BNB Chain（56）    | 26     | AAPL、AAVE、AMZN、ASTER、BNB、BTC、CAKE、COIN、DAI、DOGE、ETH、FDUSD、GOOGL、LINK、NVDA、POL、SOL、TSLA、USDC、USDE、USDT、WSTETH、WTI、XAG、XAU、XRP                                                               |
| Polygon（137）     | 22     | AAPL、AAVE、AMZN、BNB、BTC、DAI、DOGE、ETH、GOOGL、LINK、MATICX、POL、SOL、TSLA、USDC、USDE、USDS、USDT、WBTC、XAG、XAU、XRP                                                                                        |
| HyperEVM（999）    | 9      | BTC、ETH、HYPE、KHYPE、SOL、UBTC、USDC、USDE、USDT                                                                                                                                                                  |
| Base（8453）       | 34     | AAPL、AAVE、AERO、AMZN、BNB、BTC、CBBTC、CBETH、CBXRP、COIN、DAI、DOGE、ETH、EURC、GHO、GOOGL、HYPE、JITOSOL、LBTC、LINK、NVDA、PEPE、POL、SOL、TBTC、TSLA、USDC、USDE、USDS、USDT、WBTC、XAG、XAU、XRP             |
| Arbitrum（42161）  | 37     | AAPL、AAVE、AERO、AMZN、ARB、ASTER、BNB、BTC、CAKE、COIN、DAI、DOGE、ETH、EURC、GHO、GOOGL、HYPE、JLP、LINK、NVDA、PEPE、POL、PYUSD、SOL、STETH、TBTC、TSLA、USDC、USDE、USDG、USDS、USDT、WBTC、WTI、XAG、XAU、XRP |
| Avalanche（43114） | 16     | AAVE、ARB、BNB、BTC、DAI、ETH、EURC、GHO、LINK、POL、USDC、USDT、WBTC、WSTETH、XAG、XAU                                                                                                                             |

每条活跃行绑定 `chainId` + 精确代理地址 + 链上 `description()`（忽略大小写以兼容 `cbBTC / USD`、`USDe / USD`）、`decimals()`，并按时效窗口 `max(heartbeat * 2, 120s)` 校验 `latestRoundData().updatedAt`；过期、描述/小数位不符或 RPC 不可用者记 `excludedCandidates: stale_or_unusable / source_unavailable`，不进入活跃行。`source` = `chainlink-reviewed-aggregator`，`sourceTimestampIsOracleUpdate = true`。

### 2.2 Pyth Core（24 条精确 feed ID）

代码 allowlist 共 24 条：`DOCUMENTED_PYTH_SOLANA_ALIASES` 12 条 + `DOCUMENTED_PYTH_HYPEREVM_ALIASES` 4 条 + `PYTH_EVM_CORE_REVIEWED_FEEDS` 8 条（2026-12-23 第六轮新增）；publisher 当次抓取会排除过期/不可用行，实际活跃行数以 D1 `feed_registry_rows` 为准。`pythForwardOnlyFeedRegistrySource.ts` 中单测断言 24 个 active-market feed key。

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

#### 2.2.1 Pyth Core EVM deployments（8 条精确 `(chainId, feedId)`）

`pythEvmCore.ts` 固定 3 条 EVM 链的 Pyth Core 合约地址与 8 条精确 `(chainId, feedId)`，每条读取前先校验 `eth_chainId` 与本链一致，`getPriceUnsafe()` 按 `2 × timeDifferenceSeconds`（7200s）、置信比 ≤ 0.2 门控；行投影 `provider=pyth`、`networkId=<network:chainId>`、`naturalKey=<64-hex feedId>`、`source=pyth-evm-core-reviewed-registry`。

| 网络（chainId）   | alias       | feed ID（32 bytes）                                                  | 类型   | 储备计划对应项 / 用途                                                   | 状态         |
| ----------------- | ----------- | -------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------- | ------------ |
| Ethereum（1）     | `GHO/USD`   | `0x2a0e948f637a8c251d9f06055e72eb4b3880dd57848bbdb02993c8165d7df4ee` | USD 价 | 稳定币 GHO（Arbitrum 借贷抵押/债务）的独立交叉源                        | `REGISTERED` |
| Ethereum（1）     | `PYUSD/USD` | `0xc1da1b73d7f01e7ddd54b3766cf7fcd644395ad14f70aa706ec5384c59e76692` | USD 价 | 稳定币 PYUSD（Ethereum 借贷）的独立交叉源                               | `REGISTERED` |
| Ethereum（1）     | `USDE/USD`  | `0x6ec879b1e9963de5ee97e9c8710b742d6228252a5e2ca12d4ae81d7fe5ee8c5d` | USD 价 | 稳定币 USDe（Base 借贷）的独立交叉源                                    | `REGISTERED` |
| Ethereum（1）     | `USDG/USD`  | `0xdaa58c6a3ce7d4b9c46c32a6e646012c17c4a2b24c08dd8c5e476118b855a7da` | USD 价 | 稳定币 USDG（Robinhood Chain 路线）的独立交叉源                         | `REGISTERED` |
| Ethereum（1）     | `USDS/USD`  | `0x77f0971af11cc8bac224917275c1bf55f2319ed5c654a1ca955c82fa2d297ea1` | USD 价 | 稳定币 USDS（Ethereum 借贷）的独立交叉源                                | `REGISTERED` |
| Optimism（10）    | `AERO/USD`  | `0x9db37f4d5654aad3e37e2e14ffd8d53265fb3026d1d8f91146539eebaa2ef45f` | USD 价 | 加密资产 AERO（Base 借贷）的独立交叉源                                  | `REGISTERED` |
| Optimism（10）    | `HYPE/USD`  | `0x4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b` | USD 价 | HYPE 跨链参考；与 HyperEVM `HYPE/USD` 为同一 Pyth feed ID，不可重复计票 | `REGISTERED` |
| Arbitrum（42161） | `HYPE/USD`  | `0x4279e31cc369bbcc2faf022b382b080e32a8e689ff20fbc530d2a603eb6cd98b` | USD 价 | HYPE 跨链参考；与 HyperEVM `HYPE/USD` 为同一 Pyth feed ID，不可重复计票 | `REGISTERED` |

### 2.3 Chainlink 兑换率/包装资产参考率（55 个精确 `(chainId, proxyAddress)`）

`reviewedChainlinkRateFeedCatalog.ts` 固定 55 条非 USD 报价的 AggregatorV3 代理，用于储备计划中包装/流动性质押资产的兑换率证据。每条代理来自 Chainlink RDD 2026-12-23 快照，经 `description()`（逐字匹配固定的链上描述）、`decimals()`、`latestRoundData()` 新鲜度（`max(heartbeat * 2, 120s)`）逐条验证；`exchange_rate` 优先于 `dex_state_price` / `cex_price`，同一 `(chainId, base, quote)` 只保留一条。

| 链（chainId）      | 条目数 | 覆盖的 rate 对                                                                                                                                   |
| ------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ethereum（1）      | 9      | CBETH/ETH、EZETH/ETH、LBTC/BTC、RETH/ETH、RSETH/ETH、SOLVBTC/BTC、STETH/ETH、WBTC/BTC、WEETH/ETH                                                 |
| Optimism（10）     | 8      | CBETH/ETH、EZETH/ETH、RETH/ETH、STETH/ETH、WEETH/EETH、WEETH/ETH、WSTETH/ETH、WSTETH/STETH                                                       |
| BNB Chain（56）    | 5      | EZETH/ETH、LBTC/BTC、SOLVBTC/BTC、WEETH/EETH、WSTETH/STETH                                                                                       |
| Polygon（137）     | 3      | CBETH/ETH、WSTETH/ETH、WSTETH/STETH                                                                                                              |
| HyperEVM（999）    | 3      | BEHYPE/HYPE、KHYPE/HYPE、WSTHYPE/STHYPE                                                                                                          |
| Base（8453）       | 11     | CBETH/ETH、EZETH/ETH、JITOSOL/SOL、LBTC/BTC、RETH/ETH、RSETH/ETH、STETH/ETH、WEETH/EETH、WEETH/ETH、WSTETH/ETH、WSTETH/STETH                     |
| Arbitrum（42161）  | 13     | CBETH/ETH、EZETH/ETH、LBTC/BTC、RETH/ETH、RSETH/ETH、SOLVBTC/BTC、STETH/ETH、TBTC/BTC、WBTC/BTC、WEETH/EETH、WEETH/ETH、WSTETH/ETH、WSTETH/STETH |
| Avalanche（43114） | 3      | SOLVBTC/BTC、WSTETH/ETH、WSTETH/STETH                                                                                                            |

行投影：`symbol = ${base}/${quote}`（如 `RSETH/ETH`）、`category = reference-rate`、`source = chainlink-reviewed-rate-aggregator`、`metadata.quoteType = exchange-rate`、`metadata.attributeType` 记录 RDD 属性类型；`sourceTimestampIsOracleUpdate = true`。USD 价路由按既有谓词排除非 `/USD` 符号，`reference-rate` 行不得作为 USD 价消费；USD 估值需由场景按「底层 USD 价 × 兑换率」显式推导并保留两个来源。

---

## 三、补齐缺项：资产价格与包装/兑换 Feed

下表把储备计划中**尚未进入 D1 registry** 的逐项资产 Feed 全部补齐登记，并标明已存在的精确身份线索与审核前置条件。状态未标 `REGISTERED` 者一律不采集、不进入 verdict。

### 3.1 加密资产 USD 参考价（缺 0 / 共 15）

| 资产    | 场景 / 需要登记的网络                                                                    | 已收录的精确源（USD 价）                                                                                                               | 状态         |
| ------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `BTC`   | 借贷（Ethereum/Base/Arbitrum/BNB）、永续（Hyperliquid/Aster/Lighter）、DEX（Base/BNB）   | Chainlink EVM 8 链（`BTC/USD` 代理）；另 Chainlink Solana、Band、DIA、Supra、Flare、WINkLink、Reflector 交叉                           | `REGISTERED` |
| `ETH`   | 借贷（7 链）、永续（Hyperliquid/Aster/Lighter）、DEX（Ethereum/Arbitrum/Base/Robinhood） | Chainlink EVM 8 链（`ETH/USD` 代理）；另 DIA、Supra、WINkLink、Reflector 交叉                                                          | `REGISTERED` |
| `SOL`   | 借贷、永续、DEX                                                                          | Pyth Solana `SOL/USD` + Chainlink Solana / Band / DIA / Supra / Flare / Reflector 交叉；其他链/venue 的 `SOL` 不得复用该键             | `REGISTERED` |
| `BNB`   | 借贷（BNB Chain）、DEX（BNB PancakeSwap）                                                | Chainlink EVM 8 链（BNB Chain 原生 `BNB/USD` 代理）；另 Band、DIA、Supra、Flare 交叉                                                   | `REGISTERED` |
| `HYPE`  | HyperEVM、HyperCore Earn、永续、DEX                                                      | Pyth HyperEVM `HYPE/USD` + Chainlink HyperEVM `HYPE/USD`；永续场景另需新鲜独立的 CoinGecko HYPE-USD 参考                               | `REGISTERED` |
| `XRP`   | 永续（Hyperliquid/Aster）、借贷包装                                                      | Chainlink EVM 8 链（Optimism/BNB/Base/Arbitrum/Avalanche 等 `XRP/USD` 代理）；另 Band、Supra、Flare、Reflector 交叉                    | `REGISTERED` |
| `DOGE`  | 永续（Hyperliquid/Aster）                                                                | Chainlink EVM（Optimism/BNB/Polygon/Base/Arbitrum 等 `DOGE/USD` 代理）；另 Band、Supra、Flare 交叉                                     | `REGISTERED` |
| `PEPE`  | 永续（Hyperliquid/Aster）                                                                | Chainlink EVM（Optimism/Base/Arbitrum `PEPE/USD` 代理）；另 Supra、API3 交叉                                                           | `REGISTERED` |
| `ARB`   | 借贷（Arbitrum）                                                                         | Chainlink EVM（Ethereum/Optimism/Arbitrum/Avalanche `ARB/USD` 代理）；另 DIA、Supra、Flare、API3 交叉                                  | `REGISTERED` |
| `LINK`  | 借贷（Ethereum/Arbitrum）                                                                | Chainlink EVM 8 链（`LINK/USD` 代理）；另 Band、DIA、Supra、Flare、Reflector 交叉                                                      | `REGISTERED` |
| `AAVE`  | 借贷（Ethereum/Base）                                                                    | Chainlink EVM 8 链（`AAVE/USD` 代理）；另 Band、DIA、Supra、Flare 交叉                                                                 | `REGISTERED` |
| `AERO`  | 借贷（Base）                                                                             | Chainlink EVM（Base/Arbitrum `AERO/USD` 代理）；另 DIA Base pinned、Pyth EVM Core Optimism `AERO/USD` 交叉                             | `REGISTERED` |
| `CAKE`  | 借贷（BNB Chain）                                                                        | Chainlink EVM（BNB/Arbitrum `CAKE/USD` 代理）；另 Band、Supra 交叉                                                                     | `REGISTERED` |
| `ASTER` | 借贷（BNB Chain）                                                                        | Chainlink EVM（BNB/Arbitrum `ASTER/USD` 代理）；另 DIA BNB Chain pinned（`0x000A…556A`）交叉                                           | `REGISTERED` |
| `POL`   | 借贷/DEX（Polygon），含旧 `MATIC`→`POL` 迁移映射                                         | Chainlink EVM（Optimism/BNB/Polygon/Base/Arbitrum/Avalanche `POL/USD` 代理）；另 Band、Supra 交叉；旧 `MATIC` 单独在 DIA/Flare（§3.9） | `REGISTERED` |

### 3.2 稳定币 USD 参考价（缺 0 / 共 11）

| 资产    | 场景                              | 已收录的精确源（USD 价）                                                                                                                                                                                                             | 状态         |
| ------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------ |
| `USDC`  | 借贷、perps 保证金、DEX           | Pyth Solana `USDC/USD` + Chainlink EVM 8 链 + Chainlink Solana/Band/DIA/Supra/Flare/API3/WINkLink/Reflector 交叉；各链 USDC 需独立映射，不得跨链复用                                                                                 | `REGISTERED` |
| `USDT`  | 同上                              | Pyth Solana `USDT/USD` + Chainlink EVM 8 链 + Chainlink Solana/Band/DIA/Supra/Flare/API3/WINkLink/Reflector 交叉；各链独立映射                                                                                                       | `REGISTERED` |
| `DAI`   | 借贷（Ethereum/Polygon/Arbitrum） | Chainlink EVM 8 链（`DAI/USD` 代理）；另 Band、DIA、Flare 交叉                                                                                                                                                                       | `REGISTERED` |
| `USDe`  | 借贷（Base）                      | Chainlink EVM 7 链（Ethereum/Optimism/BNB/Polygon/HyperEVM/Base/Arbitrum `USDe/USD` 代理）；另 DIA Ethereum pinned、Pyth EVM Core Ethereum `USDE/USD` 交叉                                                                           | `REGISTERED` |
| `USDT0` | HyperEVM、HyperCore Earn          | Pyth HyperEVM `USDT0/USD`（DIA Hyperliquid pinned 探测返回 404，暂无第二源）                                                                                                                                                         | `REGISTERED` |
| `USDS`  | 借贷（Ethereum）                  | Chainlink EVM（Ethereum/Polygon/Base/Arbitrum `USDS/USD` 代理）；另 DIA Ethereum pinned、Pyth EVM Core Ethereum `USDS/USD` 交叉                                                                                                      | `REGISTERED` |
| `PYUSD` | 借贷（Ethereum）                  | Chainlink EVM（Ethereum/Arbitrum `PYUSD/USD` 代理）；另 Band、DIA Ethereum pinned、Pyth EVM Core Ethereum `PYUSD/USD` 交叉                                                                                                           | `REGISTERED` |
| `EURC`  | 借贷（Base）、Solana              | Pyth Solana `EURC/USD` + Chainlink EVM（Ethereum/Optimism/Base/Arbitrum/Avalanche `EURC/USD` 代理）+ Chainlink Solana/Reflector + DIA Ethereum pinned 交叉                                                                           | `REGISTERED` |
| `GHO`   | 借贷（Arbitrum）                  | Chainlink EVM（Ethereum/Optimism/Base/Arbitrum/Avalanche `GHO/USD` 代理）；另 DIA Ethereum pinned、Pyth EVM Core Ethereum `GHO/USD` 交叉                                                                                             | `REGISTERED` |
| `FDUSD` | 借贷                              | Chainlink EVM（Ethereum/BNB `FDUSD/USD` 代理）                                                                                                                                                                                       | `REGISTERED` |
| `USDG`  | DEX（Robinhood Chain WETH/USDG）  | Chainlink EVM（Ethereum/Arbitrum `USDG/USD` 代理）已收录；另 DIA Ethereum pinned、Pyth EVM Core Ethereum `USDG/USD` 交叉；Robinhood Chain（4663）聚合器 `0x61B7e5650328764B076A108EFF5fa7282a1B9aD2` 仅在该路线证据链中使用，不入 D1 | `REGISTERED` |

### 3.3 股票现货参考价（缺 6 / 共 6；xyz HIP-3）

| 证券                                            | underlying security ID / 交易时段要求                                                           | 核验前置                                                                                                                                          | 状态                     |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `AAPL`、`AMZN`、`TSLA`、`GOOGL`、`NVDA`、`COIN` | 证券现货、HIP-3 ticker、永续 market ID 分开映射；币种、NYSE 交易时段/节假日、更新时间、公司行动 | Alpaca 适配器明确标注商用授权待批、不接生产；CNBC 仅审过指数/商品基准，个股未审；需 session-aware 新鲜度政策（NYSE 日历已在仓库）与发行方赎回约束 | `UNAVAILABLE / DEFERRED` |

> 注：Chainlink 链上个股参考价（AAPL/AMZN/TSLA/GOOGL/NVDA/COIN）已按 §2.1 收录，但**不等同 xyz HIP-3 个股独立基准**，上表 6 个 HIP-3 独立基准仍 `UNAVAILABLE / DEFERRED`。Robinhood Chain Morpho 的 4663 原生 Chainlink 风格聚合器 `RHSPY/RHNVDA/RH-AAPL/USDG` 属该市场的 oracle 参数，不是 xyz HIP-3 个股的独立 USD 基准；该市场按 `telegram-market-expansion-status.md` 保持关闭。

### 3.4 指数与商品基准价（缺 6 / 共 6 + XAU 映射）

| 基准                                                     | 确切映射 / 时段                                                                                                                                                                      | 已验证线索                                                                                                                                                                                                                                                                                                                                                | 状态                   |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `SP500`、`XYZ100`                                        | venue market ID → 确切指数基准、报价币、交易时段；CNBC 1D 分钟 bar 最后收盘价 + 交易所时间戳，120s 时效                                                                              | 2026-12-20 23:36 公共 xyz 目录实测 `SP500` 挂牌未下架；2026-12-23 本机复测 CNBC 两个报价端点仍返回 `Access Denied`（Akamai）；Pyth Hermes 目录有 `US500/USD`、`US100/USD`，但 8 条 EVM 链上 `getPriceUnsafe` 均无数据且 Hermes latest 需鉴权（401）；无已审独立源                                                                                         | `CANDIDATE_DOCUMENTED` |
| `GOLD`→`XAU`、`SILVER`→`XAG`、`CL`→WTI、`BRENTOIL`→Brent | CNBC 前月期货公开报价，60s 时效；带日期的 CME/ICE 休市日历（2026–2027 完整休市日，提前收盘按休市处理，未覆盖年份 unknown 失败关闭）；偏离 >200bps 失败关闭；商品需明确合约与展期规则 | Chainlink USD 已收录 `XAU/USD`（1/10/56/137/8453/42161/43114）、`XAG/USD`（1/10/56/137/8453/42161/43114）、`WTI/USD`（56/42161），但属现货参考，不可直接充当 HIP-3 `GOLD` 基准；Pyth Hermes 目录有 `GOLD/USD`、`SILVER/USD`、`WTI1M/USD`、`BRENT/USD`，EVM 链上 `getPriceUnsafe` 无数据/过期且 Hermes latest 401；CNBC 端点 2026-12-23 仍 `Access Denied` | `CANDIDATE_DOCUMENTED` |

### 3.5 BTC 包装/托管资产兑换（缺 3 / 共 7）

| 代币                    | 额外数据要求（底层价 + 兑换率/直接市场价 + 发行/桥接风险）                                                                                                                                          | 状态                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `WBTC`、`cbBTC`、`tBTC` | 每个 token 的链/合约地址、桥接或储备/赎回关系、兑换率/折溢价；不得仅按 ticker 视为同一 token；不可只映射成 BTC                                                                                      | `REGISTERED`（USD 价；WBTC/BTC 见 Ethereum/Arbitrum、TBTC/BTC 见 Arbitrum，cbBTC 无 rate 源） |
| `LBTC`                  | USD 参考价已收录 Pyth Solana `LBTC/USD` + Chainlink Base `LBTC/USD` + DIA Ethereum pinned（2026-12-23 探测约 20 分钟未更新，按 900s 门控间歇活跃）；兑换率 `LBTC/BTC` 见 Ethereum/BNB/Base/Arbitrum | `REGISTERED`（USD 价 + 兑换率）                                                               |
| `SolvBTC`               | 兑换率 `SOLVBTC/BTC` 已收录 Chainlink Ethereum/BNB/Arbitrum（`exchange_rate`）+ Avalanche（`dex_state_price`）；无独立 USD 源，USD 需由 `BTC/USD × SOLVBTC/BTC` 显式推导                            | `REGISTERED`（兑换率；USD 价缺）                                                              |
| `BTCB`                  | 无已审独立 USD/兑换率源：Chainlink RDD 仅 Arbitrum Streams/DexPrice（无 proxy）；DIA BSC `BTCB` 报价 2026-12-03 后过期；Pyth/Supra/Band/API3 无条目                                                 | `CANDIDATE_DOCUMENTED`                                                                        |
| `kBTC`                  | DIA Ethereum pinned `0x73E0…Db98` 已纳入（按 900s 时效门控；2026-12-23 探测约 47 分钟未更新，仅在新鲜时进入 active rows）；Chainlink/Pyth/Supra/Band/API3 无条目                                    | `REGISTERED`（DIA 门控候选；常被排除）                                                        |

### 3.6 ETH 包装/LST/再质押兑换（缺 1 / 共 8）

| 代币                                        | 额外数据要求                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | 状态                             |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `WETH`                                      | 已有 DIA + Supra `WETH/USD`；运行时另按共识别名映射 ETH（零轮询）；合约/赎回证据仍待补                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `REGISTERED`（USD 价）           |
| `cbETH`、`wstETH`、`stETH`、`weETH`、`rETH` | 已有精确 USD 价：Chainlink `CBETH/USD`（Base）、`WSTETH/USD`（Ethereum/Optimism/BNB/Avalanche）、`STETH/USD`（Ethereum/Optimism/Arbitrum + DIA/Supra/API3）、`weETH/USD`（Optimism）、Supra `RETH/USD`；第六轮新增 DIA Ethereum pinned `CBETH/USD`、`WSTETH/USD`、`RETH/USD`、`WEETH/USD` 交叉；兑换率已收录 Chainlink rate：`CBETH/ETH`（1/10/137/8453/42161）、`WSTETH/ETH`（10/137/8453/42161/43114）、`WSTETH/STETH`（10/56/137/8453/42161/43114）、`STETH/ETH`（1/10/8453/42161）、`WEETH/ETH`（1/10/8453/42161）、`WEETH/EETH`（10/56/8453/42161）、`RETH/ETH`（1/10/8453/42161）；退出限制证据仍待补 | `REGISTERED`（USD 价 + 兑换率）  |
| `rsETH`                                     | 已有 DIA Ethereum pinned `RSETH/USD`（第六轮新增，2026-12-23 探测新鲜）+ Chainlink rate `RSETH/ETH`（Ethereum/Base/Arbitrum）；Pyth HyperEVM `RSETH/USD` 仍过期，不作为来源                                                                                                                                                                                                                                                                                                                                                                                                                                 | `REGISTERED`（USD 价 + 兑换率）  |
| `ezETH`                                     | 兑换率已收录 Chainlink rate：`EZETH/ETH`（Ethereum/Optimism/BNB/Base/Arbitrum）；无独立 USD 源（DIA Ethereum pinned 探测 209 分钟未更新，未纳入；Pyth 无 `EZETH/USD` 条目），USD 需由 `ETH/USD × 兑换率` 显式推导                                                                                                                                                                                                                                                                                                                                                                                           | `REGISTERED`（兑换率；USD 价缺） |

### 3.7 HYPE 包装/质押兑换（缺 2 / 共 4）

| 代币                | 额外数据要求                                                                                                                                                                                                               | 状态                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `WHYPE`             | 运行时按共识别名复用 `HYPE` 价（零轮询），不单开采集                                                                                                                                                                       | `REGISTERED`（运行时别名）       |
| `wstHYPE`、`beHYPE` | 兑换率已收录 Chainlink HyperEVM `WSTHYPE/STHYPE`、`BEHYPE/HYPE`（`exchange_rate`，两条均为新鲜聚合器）；Pyth HyperEVM 的 `.RR` 仍过期/revert，不作为来源；USD 需由 `HYPE/USD × 兑换率` 显式推导（`STHYPE/USD` 暂无已审源） | `REGISTERED`（兑换率；USD 价缺） |
| `kHYPE`             | 已收录 `KHYPE/USD` 与 `KHYPE/HYPE.RR`（Pyth HyperEVM + Chainlink HyperEVM）；`.RR` 不可当作 USD 价                                                                                                                         | `REGISTERED`                     |

### 3.8 BNB/XRP/SOL 包装资产兑换（缺 2 / 共 7）

| 代币              | 额外数据要求                                                                                                                                                                                                                                                                                          | 状态                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `WBNB`            | 运行时按共识别名复用 `BNB` 价（零轮询），不单开采集                                                                                                                                                                                                                                                   | `REGISTERED`（运行时别名） |
| `asBNB`           | 无已审源（Pyth Hermes 无 `asBNB` 条目；Chainlink RDD 无 proxy/rate；DIA `BinanceSmartChain/0x7773…12b6` 无报价；Supra/Band/API3 无条目）；保持 fail-closed                                                                                                                                            | `CANDIDATE_DOCUMENTED`     |
| `cbXRP`           | Chainlink Base `CBXRP/USD` 已收录                                                                                                                                                                                                                                                                     | `REGISTERED`               |
| `JitoSOL`、`mSOL` | USD 价已收录（JitoSOL：Pyth Solana + Chainlink Solana + Chainlink Base；mSOL：Pyth Solana），兑换率 `.RR` 已收录（`JITOSOL/SOL.RR`、`MSOL/SOL.RR`）；第六轮新增 DIA Solana pinned `JITOSOL/USD`、`MSOL/USD` 交叉（900s 门控，探测时 mSOL 约 29 分钟未更新、间歇活跃）；合约/mint 身份与赎回约束仍待补 | `REGISTERED`               |
| `jupSOL`          | 兑换率 `JUPSOL/SOL.RR` 已收录（Pyth Solana）；Chainlink RDD 无 JUPSOL rate；无独立 USD 源，USD 需由 `SOL/USD × JUPSOL/SOL.RR` 显式推导                                                                                                                                                                | `REGISTERED`（率）         |
| `JLP`             | USD 价已收录（Pyth Solana + Chainlink Solana + Chainlink Arbitrum `JLP/USD`）；NAV、池内底层资产与赎回约束仍待补                                                                                                                                                                                      | `REGISTERED`（USD 价）     |

### 3.9 Polygon 迁移/LST（缺 0 / 共 4）

| 项                         | 额外数据要求                                                                                                 | 状态                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `MaticX`                   | Chainlink Polygon `MATICX/USD` 已收录                                                                        | `REGISTERED`               |
| 旧 `MATIC`                 | DIA + Flare `MATIC/USD` 已收录（DIA 对 pinned MATIC 合约返回 `POL` ticker，已按身份校验）；不得与 `POL` 合并 | `REGISTERED`               |
| `WMATIC`、`WPOL`           | 运行时按共识别名复用 `MATIC` 价（零轮询），不单开采集                                                        | `REGISTERED`（运行时别名） |
| `MATIC`→`POL` 迁移生效状态 | 仍待补链上迁移状态证据                                                                                       | `EVIDENCE_ONLY`            |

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

| 类别                      | 储备计划要求            | 已收录（D1 allowlist，全部 10 个 forward-only source）                                                                                     | 仍待审核 / 低消耗处置                                                                                            |
| ------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| 加密资产 USD 参考价       | 15                      | 15/15（Chainlink EVM 8 链 + Pyth/CL-Solana/Pyth EVM Core/Band/DIA/Supra/WINkLink/Reflector 多源交叉；`AERO` 第六轮补 DIA + Pyth EVM Core） | 各链覆盖仍按 active registry，缺失链/venue 不推断                                                                |
| 稳定币 USD 参考价         | 11                      | 11/11（`USDT0` 仅 Pyth HyperEVM；`USDE`/`USDS`/`PYUSD`/`GHO`/`USDG`/`EURC` 第六轮补 DIA 与 Pyth EVM Core 交叉）                            | 多链完整映射按消费场景补齐，不额外开轮询                                                                         |
| 股票现货参考价（HIP-3）   | 6                       | 6/6 链上 Chainlink 参考价（AAPL/AMZN/TSLA/GOOGL/NVDA/COIN）；**不等同 HIP-3 独立基准**                                                     | 6 个 HIP-3 独立基准仍 `UNAVAILABLE / DEFERRED`（商用授权未批）                                                   |
| 指数与商品基准价（HIP-3） | 6 + XAU 映射            | 3/6（XAU/XAG/WTI 精确 Chainlink 源 + Pyth `XAU/USD` 现货参考）                                                                             | 缺 `SP500`/`XYZ100`/`BRENT`：CNBC 端点本机 `Access Denied`，走 xyz HIP-3 venue 证据链，不入 D1                   |
| BTC 包装/托管兑换         | 7                       | 4/7（WBTC、CBBTC、TBTC、LBTC 已有精确 USD 价；`kBTC` 新增 DIA pinned 门控候选，探测时过期常被排除）                                        | 缺 `BTCB`/`SolvBTC`（无已审独立源，保持 fail-closed）、`kBTC` 稳定覆盖及全部兑换/储备证据                        |
| ETH 包装/LST/再质押兑换   | 8                       | 7/8（第六轮新增 DIA `RSETH/USD`；`WSTETH`/`CBETH`/`RETH`/`WEETH` 亦补 DIA 交叉）                                                           | 缺 `EZETH` USD 价（DIA 探测 209 分钟未更新未纳入，保持 fail-closed）及兑换率/退出限制                            |
| HYPE 包装/质押兑换        | 4                       | 1/4（KHYPE：Pyth USD + `.RR` + Chainlink HyperEVM）                                                                                        | `WHYPE` 已在运行时复用 `HYPE` 价（零轮询）；缺 `wstHYPE`/`beHYPE`（Pyth HyperEVM 过期/revert，保持 fail-closed） |
| BNB/XRP/SOL 包装资产兑换  | 7                       | 4/7（JitoSOL、mSOL、JLP、CBXRP 已有 USD 价；`JitoSOL`/`mSOL` 第六轮补 DIA Solana pinned 交叉）                                             | `WBNB` 已在运行时复用 `BNB` 价（零轮询）；缺 `asBNB` 与 `jupSOL` USD 价                                          |
| Polygon 迁移/LST          | 4                       | 4/4（`POL` Chainlink 6 链、`MATICX` Chainlink Polygon、`MATIC` DIA+Flare；`WMATIC`/`WPOL` 运行时别名）                                     | `MATIC`→`POL` 迁移生效状态待补证据                                                                               |
| 借贷部署状态              | 27 协议 / 7 链          | 0（非 D1 价格 registry）                                                                                                                   | 27（按场景证据链审核）                                                                                           |
| 永续 venue                | 4 venue / 12+7+7+2 市场 | 0（非 D1 价格 registry）                                                                                                                   | 4 venue                                                                                                          |
| DEX 单池路线              | 15                      | 0（非 D1 价格 registry）                                                                                                                   | 15（6 条 CAUTION + Robinhood 已开放）                                                                            |

**当前状态（2026-12-23 实施后）：**

1. **P0 精确 USD 参考价缺口已闭合**：Ethereum / Base / Arbitrum / BNB / Polygon / HyperEVM 的 `BTC`、`ETH`、`USDC`、`USDT`、`WETH`、`WBTC`、`CBBTC`、`SOL`、`BNB`、`HYPE` 等已有精确 Chainlink 代理地址与链上新鲜度校验，按每小时 forward-only 发布进入 D1。此前 Pyth-only 版本为 15 条活跃行。
2. **2026-12-23 第二轮扩展（owner 授权「参照旧架构补充可获得的数据」）**：新增 6 个已验证 provider source 全部并入同一 forward-only registry——Chainlink Solana（RDD OCR2 Transmissions 原始账户解码）、Band（reviewed-signal 交集）、DIA（pinned `assetQuotation`）、Supra（DORA `get_proof` OracleProofV2 解码）、Flare（FTSOv2 `getFeedById`）、API3（communal `Api3ReaderProxyV1` 批量 `read()`）。全部经 `forwardOnlyEvidenceBundle` 共享有界证据路径：字节上限、429 重试、逐请求原始响应字节留档、safe-ID 校验。生产回执（2026-12-23 08:08 UTC，`d1-feed-registry-publish.yml` run `51282893853`）：**`row_count=274`、`excluded_count=53`、`activated=true`、`hourly_written=5`、`version=v1-1798013287205-ccafccc4...`；生产 SHA `016e8bb3`**。manifest 8 个 provider 完整，其余 5 家保持 `omitted:source_not_verified`。四场景 Telegram 人工回测仍为 NOT RUN，以真实评估为准。
3. **2026-12-23 第三轮扩展后**：生产 registry 已含 WINkLink Tron 5 条（BTC/ETH/WBTC/USDT/USDC 官方聚合器）与 Reflector Stellar 9 条（BTC/ETH/SOL/XRP/LINK/UNI/USDT/USDC/EURC），与既有 provider 交叉一致（如 WinkLink BTC ≈ Reflector BTC ≈ $47.3k）。最新生产回执见上方第三轮扩展段。
4. **维持严格白名单**：新增 feed 必须先写入本清单与 `reviewedFeedCatalog.ts` / `pythEvmCore.ts` / `diaConstants.ts` 的 pinned 身份集合，owner 审核后再发布；不按 ticker 推断、不扩 provider。
5. **剩余场景证据链**：包装/兑换率、协议状态、永续 venue 与 DEX 池级报价仍按各自场景规则消费，不进入 D1 价格 registry。
6. **2026-12-23 第六轮跨 provider 独立核验**：Pyth EVM Core 新增 8 条精确 feed（`pythEvmCore.ts`，Ethereum 5 + Optimism 2 + Arbitrum 1），DIA 新增 18 个 pinned `assetQuotation`（含 `RSETH/USD` 使 ETH 包装资产 USD 覆盖达 7/8）。全部沿用既有 forward-only 证据路径与时效门控；DIA 对 `KBTC`/`LBTC`/`mSOL` 等按 900s 门控间歇活跃，过期即 `stale_or_unusable`。生产发布回执：`d1-feed-registry-publish.yml` run `51327526173`（2026-12-23 12:05 UTC）`row_count=345`、`excluded_count=76`、`provider_count=13`、`activated=true`、`hourly_written=5`、`version=v1-1798027545353-f9918448...`（生产 SHA `15e962e5`）。

**明确不做：** 不按 ticker 扩 `DOCUMENTED_PYTH_*_ALIASES`；不恢复 Turso / 旧 Supabase `oracle_feeds` / `feedDiscovery` 等已退役路径；不把 `.RR` 兑换率当 USD 价；不把 Chainlink/Pyth 个股或 `XAU/USD` 直接当 HIP-3 独立基准；不把池报价扩展到未审查交易对；不为无法获取或商用授权未批的来源开启生产采集。
