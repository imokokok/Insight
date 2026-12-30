# 市场数据逐项核对与分场景说明

本文件描述 2026-12-29 数据架构与评估方案第二、第三阶段的落地结构：市场需求逐项核对、其他 EVM 借贷市场复用数据目录的结论、Hyperliquid 与 Aerodrome 的分场景说明，以及按市场记录的真实用量。

第一阶段建立的数据目录回答「拿到了什么数据、来自哪里」，本阶段回答「这个市场需要的每一项数据是否真的被满足」。核对层只描述，不参与裁决：不新增或删除证据观察行，不改变任何结论，不改动签名、回放与授权机制。

## 代码位置

| 模块                                            | 职责                                                                                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/lib/telegram/market-data-requirements.ts`  | 逐项核对：把市场配置声明的数据项对照签名证据契约，输出状态、来源、时间、单位与独立性 |
| `src/lib/telegram/scenario-data-explanation.ts` | 分场景说明：本次评估实际取得的市场数据、价格偏差说明与产品范围边界                   |
| `src/lib/lending/providerFanout.ts`             | 价格提供方扇出：实际咨询了哪些来源、成功、失败、不支持与计入共识的数量               |
| `src/lib/telegram/market-config.ts`             | 市场配置新增 `dataRequirements`，逐项声明该市场需要的数据                            |
| `src/lib/telegram/genericLendingEvidence.ts`    | 通用 EVM 借贷部署的链级身份绑定，Base 之外的 Aave 部署同样可产生身份绑定证据         |

## 核对项

市场配置逐项声明五类数据需求，每一项在评估时被对照签名证据契约核对：

| 类别                  | 含义                                | Base Aave 的实际来源                                               |
| --------------------- | ----------------------------------- | ------------------------------------------------------------------ |
| `protocol_parameters` | 协议参数（储备配置、LTV、清算阈值） | 目标区块上的链上读取，绑定池或储备合约                             |
| `protocol_used_price` | 协议自己使用的价格                  | 同区块预言机读数；已验证 feed 合约、读取方法与源时间绑定进签名摘要 |
| `reference_price`     | 参考价格                            | 已登记 feed 的共识层，属于派生层，不是独立来源                     |
| `asset_relationship`  | 资产关系（原生、包装、可兑换）      | 证据中绑定的资产地址与配置声明的关系一致即算满足                   |
| `user_declared_value` | 调用方申报的估值                    | 输入来源中登记为 `user_declared` 的字段                            |

每项输出六种状态之一，以及独立的「来源独立性」维度：

| 状态           | 含义                                           |
| -------------- | ---------------------------------------------- |
| `SATISFIED`    | 数据取得，且来源、时间与适用性可接受           |
| `MISSING`      | 数据未取得，或读取失败                         |
| `STALE`        | 数据存在，但超出适用时效窗口                   |
| `INAPPLICABLE` | 载体存在，但属于另一条链、另一个池或另一个资产 |
| `CONFLICT`     | 两个来源互相冲突，或偏差越过该市场阈值         |
| `UNBOUND`      | 数值存在，但其来源身份没有绑定进签名证据       |

独立性维度单独给出 `independent`、`derived` 或 `none`：同一上游的多个渠道永远只算一个来源，共识层属于派生层，不计入独立来源。

**统计口径（三层不可混同）**：

1. **运营主体不同**：由主引擎 v2.1 的 `sourceGroups.ts` 按 ERC-8004 主体级分组，服务签名裁决的独立组门槛；白标/转售只在观察到后加入别名表，不猜测。
2. **数据上游不同**：本层与数据目录 `data-catalog.ts` 共用规范化 `upstreamGroup`——链上来源统一为 `onchain:<chainScope>:<lowercase contract>`，提供方来源为 `provider:<family>`，无法识别为 `UNKNOWN` 且不可计入独立。`summary.independentCount` 按去重后的上游组计数，并列出 `independentGroups`；同一个 feed 同时满足协议价格与参考价格两项时仍只算一个上游组，不再按核对项重复计数。
3. **经济信息真正独立**：目前未建模。多个运营主体可能转发同一批 CEX 成交或同一组 publisher，包装资产价格可能与底层同源，因此上游组数量不能被读作「N 份独立市场信息」。目录与核对层均带 `independenceBasis: 'upstream_group_only'` 明确这一边界。

核对层会读取评估结果中来源自己报告的价格结论。如果来源报告「没有取得可用价格」，即使证据观察行写着 `SOURCE_REPORTED`，参考价格项也判为 `MISSING`（`DATA_UNAVAILABLE`），因为价格输入失败与价格偏差是两回事。

## Base Aave WETH/USDC 样例

以 Base Aave V3 的 WETH 抵押、USDC 借款为例，九项核对结果（实盘读取，2026-12-30）：

| 核对项                             | 状态        | 说明                                   |
| ---------------------------------- | ----------- | -------------------------------------- |
| 储备参数                           | `SATISFIED` | 链上读取，绑定 Base 池合约，独立来源   |
| 协议使用的价格（抵押品、借入资产） | `MISSING`   | 同区块预言机读数未取得可用值           |
| 参考价格（抵押品、借入资产）       | `MISSING`   | 来源报告未取得可用价格，属价格输入失败 |
| 资产关系（抵押品、借入资产）       | `SATISFIED` | 证据绑定的资产地址与配置声明一致       |
| 调用方申报估值（抵押品、负债）     | `SATISFIED` | 输入来源登记为 `user_declared`         |

结论是 5 项满足、4 项缺失，整体 `PARTIAL`。缺失的两类价格正是评估结论受限的直接原因，核对层如实呈现，不做掩盖。

## 其他 EVM 借贷市场复用结论

结论：目录结构本身可以复用，但只有具备链级身份绑定的市场才能进入逐项核对。

已注册版本化市场配置并具备链级身份绑定的市场：

| 市场              | 链    | 参数来源                             | 备注                           |
| ----------------- | ----- | ------------------------------------ | ------------------------------ |
| Aave V3 Base      | 8453  | Base 池合约 `getConfiguration`       | 第一阶段已落地                 |
| Aave V3 Ethereum  | 1     | Ethereum 池回放                      | 独立参考价格来自 RedStone 基准 |
| Aave V3 Polygon   | 137   | `UiPoolDataProvider.getReservesData` | 本阶段新增                     |
| Aave V3 Arbitrum  | 42161 | `UiPoolDataProvider.getReservesData` | 本阶段新增                     |
| Aave V3 BNB Chain | 56    | `UiPoolDataProvider.getReservesData` | 本阶段新增                     |

关键事实：Polygon 与 Arbitrum 使用同一个 Aave V3 Pool 地址 `0x794a6135...`。仅凭合约地址无法区分两条链的上游，因此目录的上游分组一律按「链 + 合约」划分，核对层也会在链不匹配时给出 `WRONG_CHAIN_PARAMETERS`。两条链的参数互不替代，这一点有专门的验收用例。

暂未注册市场配置的原因：Morpho Blue、Compound V3、Euler V2、Venus、Lista Moolah、Dolomite、Fluid 的参数来源身份形态各不相同（市场 ID、Comet 合约、金库地址等），当前证据观察行没有绑定来源描述符，进入目录后上游会被标注为 `UNKNOWN`，既无法参与链级隔离，也无法通过逐项核对。这些市场继续按既有裁决口径运行，不因缺少配置而改变结论。

## 分场景说明

`scenarioDataExplanation` 在每次评估中给出该场景特有的读法：

- 借贷场景：协议参数来源、最大 LTV 与清算阈值、池或储备身份、参与价格核对的腿数、各腿最大价格偏差。
- 永续场景：场所市场 ID、标记价格、指数价格、买卖价差、未平仓量、数据新鲜度、共识与场所价格偏差。偏差单独报告，不与证据覆盖混为一谈，并明确本报告不构造、不授权、不提交订单。
- DEX 场景：已审池地址、输入金额、预期输出、最小输出、价格影响、报价新鲜度、路由跳数。该池报价没有绑定独立参考价格来源，报价比较不构成价格一致性证明；同时给出仅报价范围说明：报价比较通过不等于交易已获许可，也不保证成交价格与滑点。

## 运行与成本指标

每次评估按市场记录：请求次数、RPC 调用量、读取与写入字节、耗时、重试次数、失败原因，以及真实的价格提供方扇出（咨询数、成功数、失败数、不支持数、计入共识数）。

采集只观察已经产生的证据契约与已经发生的提供方调用，不新增扫描、扇出或写库。计数与字节均有上限。

`reusedReferencePrices` 的口径是「本次评估内由已经服务过其他条目的同一上游复用的参考价格条数」，`distinctPriceUpstreams` 是本次评估涉及的不同价格上游数量。两个数字分开看，才能区分「多次读同一个上游」与「多个独立上游」。

重试次数按实际观察记录：当前评估路径没有可观察的重试层时，该计数为 0，是观察结果而不是假设。

### 扇出为零时的失败原因

共识读取在零覆盖时中止，此前中止会丢掉整个扇出明细，于是「没有提供方被咨询」与「没有提供方可咨询」在指标里长得一模一样，`failureReasons` 也是空的。现在中止会带上两类明细：

- 每个提供方的结果（`unsupported` 或 `error`），据此可以还原被咨询过的提供方、成功数与失败数。
- 扇出根本没开始时的原因（`coverageReason`）：区分「feed registry 不可用」与「registry 里没有覆盖该资产该链的 feed」。这两者是不同的故障，不允许折叠成一个沉默的 0。

对应到运行时指标：`providerFanout.consulted` 仍然是实际被咨询的数量（扇出没开始时就是 0），而失败原因会同时出现在 `providerFanout.failures` 与顶层 `failureReasons`。

本地环境没有 Worker 运行时绑定，`readActiveFeedRegistryFromWorkerIfBound()` 返回空，因此本地实盘一律是「零提供方被咨询 + registry 不可用」。这不是缺陷，是环境事实；生产运行时有 D1 绑定。

### 目录可用性与价格的区别

`insight-oracle:*` 这类价格通道的观察行是**签名的评估结论**。当共识没有参与者时，这一行存在且已签名，但它没有携带任何价格。目录因此按载荷中的参与者数量判定可用性：参与者为 0 的价格通道记为 `MISSING`，不会因为「行已验证」就算作可用参考价。原始证据状态仍保留在 `evidenceStatus` 里，信息不丢失。

这与逐项核对层的判定口径一致：目录说 `MISSING`，核对项也判 `MISSING` + `DATA_UNAVAILABLE`。

## 验收清单

| 编号 | 用例                   | 通过条件                                                                                                                                               |
| ---- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| B1   | 正常数据               | 每项核对给出状态、来源、源时间、获取时间与报价单位，通过情况随实际数据变化                                                                             |
| B2   | 来源缺失               | 对应项判为 `MISSING` 与 `DATA_UNAVAILABLE`，整体状态不是 `SATISFIED`                                                                                   |
| B3   | 数据过期               | 对应项判为 `STALE` 与 `DATA_STALE`                                                                                                                     |
| B4   | 同源重复               | 同一上游的多个渠道标记 `duplicateChannel`，独立性不记为 `independent`                                                                                  |
| B5   | 资产不匹配             | 对应项判为 `INAPPLICABLE`，不按相同名称自动映射                                                                                                        |
| B6   | 价格冲突               | 对应项判为 `CONFLICT`；来源报告价格冲突与偏差越限分别使用不同原因码                                                                                    |
| B7   | 价格输入失败与偏差分开 | 偏差为零且来源报告失败时判为 `DATA_UNAVAILABLE`，不误报为价格偏差                                                                                      |
| B8   | 链级隔离               | Polygon 与 Arbitrum 共用池地址时仍判为 `INAPPLICABLE` 与 `WRONG_CHAIN_PARAMETERS`                                                                      |
| B9   | 永续偏差说明           | 永续场景给出场所市场数据与共识偏差数值，偏差单独报告                                                                                                   |
| B10  | 仅报价范围             | DEX 场景给出池报价数据与仅报价范围说明，报价比较不表述为交易许可                                                                                       |
| B11  | 真实用量               | 指标记录真实提供方扇出与失败原因，复用计数与独立上游计数分开给出                                                                                       |
| B12  | 扇出为零仍有原因       | 没有提供方被咨询时，`failureReasons` 记录扇出未开始的原因，不为空                                                                                      |
| B13  | 无价格不记为可用       | 共识参与者为 0 的价格通道在目录里记为 `MISSING`，不因行已验证就算可用参考价                                                                            |
| B14  | 协议价格来源绑定       | 同块对齐且 feed 合约、方法与源时间已绑定时判 `SATISFIED`，仅有数值时仍判 `UNBOUND`                                                                     |
| B15  | 上游组去重与口径统一   | 同一 feed 满足多个核对项时 `independentCount` 按去重上游组计；目录与核对层的 `upstreamGroup` 格式一致，并标记 `independenceBasis: upstream_group_only` |

对应自动化用例：`src/lib/telegram/__tests__/market-data-requirements.test.ts`、`scenario-data-explanation.test.ts`、`generic-lending-evidence.test.ts`、`market-config.test.ts`、`assessment-metrics.test.ts`、`data-catalog.test.ts`、`src/lib/safety/preTrade/__tests__/providerCoverage.test.ts`、`src/lib/safety/preTrade/__tests__/abortedFanoutIsNotEvidence.test.ts`、`src/lib/lending/__tests__/providerFanout.test.ts`、`src/lib/lending/__tests__/sameBlockOraclePrice.test.ts`，以及 `telegram-bot/test/message-budget.test.mts`。

分场景说明的字段上限是渲染上限，不是读数过滤器：永续场景共九项，其中「共识与场所价格偏差」排在末位，早期的八项上限会把这一项静默丢掉，于是该场景最需要单独报告的数字反而缺失。上限已提到十项，并用用例锁定该字段存在。

## 安全评审边界

本阶段没有改动签名、回放与授权机制。证据观察行的数量、提供方白名单与结论口径保持不变；新增的核对层、说明层与指标字段都只读既有数据。任何涉及签名、回放、授权语义的变更需要单独的安全评审。

### 单独评审：零覆盖中止路径的提供方明细

本轮唯一的语义相关改动在共识零覆盖的中止路径上：中止原本返回空的提供方明细，现在返回每个被咨询提供方的结果与失败原因。这是可观测性，不是新证据，因此单独评审其对裁决的影响。

评审范围与结论：

| 检查项     | 结论                                                                                                                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 签名载荷   | 未变。`providerPrices` 只写入 `pre_trade_checks` 审计表，不进入签名载荷。Telegram 评估的 `assessmentHash` 覆盖整个评估体，新增字段随评估体一并被覆盖，属内容扩展而非载荷结构变更。                                                                        |
| 裁决计算   | 未变。`computeMaxDeviation`、`computeSpread`、`computeStaleRisk`、`evaluateStalenessRules` 一律先筛 `status === 'success'` 且 `countsTowardOracleQuorum`；中止条目为 `price: 0`、`countsTowardOracleQuorum: false`、`status` 非 success，因此全部被排除。 |
| 评估范围   | 未变。`buildAssessmentScope` 只把 `status === 'success' && price > 0` 计为已评估维度，失败提供方仍落在 `NO_RESPONDING_PROVIDERS`。                                                                                                                        |
| 授权与回放 | 未变。鉴权、密钥注册表、防重放窗口、有效期均未改动；决策哈希的校验侧与签发侧用同一函数重算，一致性不受影响。                                                                                                                                              |
| 对外暴露   | 未新增暴露面。`pre-trade` API 早已整体返回 `providerPrices`（含 `errorMessage`）；扇出明细只是其中的子集，额外经 MCP 工具的 `JSON.stringify(result)` 暴露，与既有事实一致。错误文本上限 4 条、每条 120 字符，控制字符已剔除。                             |

回归防线：`src/lib/safety/preTrade/__tests__/abortedFanoutIsNotEvidence.test.ts` 锁定三条不变量——失败提供方产生零偏差、零价差、零过期判定，不产生过期阻断因子，且不把预言机维度记为已评估。

### 单独评审：协议价格来源身份绑定

`sameBlockOracle` 在调用方显式 pin `targetBlockNumber` 且同块价格未对齐时会把守卫判为 `BLOCK`，因此它是裁决相关输入。此前 `SameBlockOraclePriceSummary` 只有数值、块号与源时间，没有 feed 身份，且核对层按裸数值读取时只能把协议价格项留在 `MISSING`，生产上连 `UNBOUND` 都没有机会表达。本轮把 `fetchPriceWithDatabase` 已经拿到的 `verification.contractAddress` / `method` / `chainId` 以有界字段绑定进签名摘要，并让核对层据此把「同块对齐 + 已验证合约 + 源时间」的协议价格判为 `SATISFIED`，否则维持 `UNBOUND`。

| 检查项     | 结论                                                                                                                                                                  |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 签名载荷   | 仅在 `SameBlockOraclePriceSummary` 增加可选 `source` 身份字段；`assessmentHash` 覆盖整个评估体，签发与校验两侧同一 canonical 序列化，旧决策仍按原对象重算并通过验证。 |
| 证据观察行 | 数量、提供方白名单与 `evidenceReview` 口径均不变；不新增观察行，不把协议价格伪装成独立的签名证据观察。                                                                |
| 裁决计算   | 未变。`applyBlockAlignmentPolicy` 的输入与 `BLOCK` 条件不变；绑定只影响描述性的 `marketDataRequirements` 状态，不参与 verdict。                                       |
| 字段边界   | 合约地址须匹配 `0x` + 40 位十六进制并转小写，方法与提供方分别限长 60 / 40 字符；源时间仅接受有限毫秒值并转 ISO。地址不合法时不绑定身份。                              |
| 授权与回放 | 未变。鉴权、密钥注册表、防重放窗口、有效期均未改动。                                                                                                                  |

回归防线：`src/lib/lending/__tests__/sameBlockOraclePrice.test.ts` 与 `src/lib/telegram/__tests__/market-data-requirements.test.ts` 分别锁定「身份从已验证观察绑定、非法地址不绑定」和「仅数值保持 `UNBOUND`、同块对齐且有身份才 `SATISFIED`」。
