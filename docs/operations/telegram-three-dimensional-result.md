# Telegram 评估三维结果与数据目录

本文件描述 2026-12-29 数据架构与评估方案第一阶段的落地结构：数据目录、版本化市场配置、三维结果展示、机器可读原因码和按市场的运行指标。

方案要求用户能分清「数据是否取得」「证据是否核验」「结论为什么受限」。因此价格检查通过与 3/3 VERIFIED 不再混为一谈：0/3 VERIFIED 表示关键证据尚未独立核验，不代表缺少三个价格 feed。

本阶段不改动签名、回放与授权机制，也不改变任何既有裁决口径。三维结果只解释既有结论，不参与裁决。

## 代码位置

| 模块                                           | 职责                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------- |
| `src/lib/telegram/data-catalog.ts`             | 数据目录：来源提供方、上游来源、资产与市场标识、链范围、报价单位、时间、适用范围 |
| `src/lib/telegram/market-config.ts`            | 版本化市场配置：协议与网络、池或储备身份、资产关系、所需数据、时效与偏差规则     |
| `src/lib/telegram/three-dimensional-result.ts` | 三维结果与原因码，展示用单行渲染                                                 |
| `src/lib/telegram/assessment-metrics.ts`       | 按市场的请求次数、RPC 调用量、读写字节、耗时、重试、失败原因、参考价格复用数     |
| `telegram-bot/src/message-budget.ts`           | Telegram 消息长度预算，可选三维区块优先丢弃                                      |

## 数据角色

| 角色                     | 内容与复用范围                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------- |
| `protocol_state`         | 协议参数、储备配置、协议实际使用的价格；按目标链、协议部署及市场读取                        |
| `market_reference_price` | 适用的 ETH/USD 与 USDC/USD 等参考价格；满足资产关系、报价单位、时效和来源条件时可跨市场复用 |
| `asset_relationship`     | 链与合约身份、包装或兑换关系、计价单位与精度；资产名称相同不足以证明等价                    |

## 同源去重

目录为每条数据记录上游分组 `upstreamGroup`：

- 链上读取按「链 + 合约地址」分组，因此 Base Aave V3 Pool 与 Ethereum Aave V3 Pool 永远是两个独立来源，互不替代。
- 同一上游的不同投递渠道归入同一族，例如 `chainlink-aggregator:*` 与 `chainlink-data-feeds:*` 同属 `provider:chainlink`，只算一个独立来源。
- Insight 自身的一致性证明（`insight-oracle:*`、`oracle-consensus`）属于派生层，不计入独立来源。
- 无法识别上游的提供方标注为 `UNKNOWN`，同样不计入独立来源。

## 三维结果

| 维度       | 内容                                                               |
| ---------- | ------------------------------------------------------------------ |
| 数据可用性 | 已获取、缺失、过期；逐条保留来源、源时间与获取时间                 |
| 证据覆盖   | VERIFIED / SOURCE_REPORTED / UNMAPPED 等状态及 `verified/required` |
| 风险结论   | ALLOW / CAUTION / BLOCK，附机器可读原因码与用户可读说明            |

原因码覆盖：数据不可用（`DATA_UNAVAILABLE`）、资产或市场未映射（`ASSET_OR_MARKET_UNMAPPED`）、数据过期（`DATA_STALE`）、来源冲突（`SOURCE_CONFLICT`）、价格偏差（`PRICE_DEVIATION`）、产品范围限制（`SCOPE_QUOTE_ONLY`）、链参数身份不匹配（`WRONG_CHAIN_PARAMETERS`）、证据覆盖不足（`INSUFFICIENT_EVIDENCE_COVERAGE`）。多种原因可以同时出现。

价格偏差优先从评估结果的结构化字段读取（`oracleChecks.*.maxDeviationPct` 与腿裁决、`venue.consensusVenueDeviationPct`），只有在上游没有发布偏差数值时才回落到文本匹配。

## 市场配置

市场配置带版本号和适用范围说明，按「协议 + 网络 + 池或储备身份」定位。Base Aave V3 的 WETH/USDC 配置把 LTV 与清算参数绑定到 Base 部署；Ethereum Aave 是独立配置，任何情况下都不能替代 Base 参数，链不匹配时以 `WRONG_CHAIN_PARAMETERS` 记录并写入评估限制。资产关系区分 `native`、`wrapped`、`redeemable` 与 `unknown`，Base 上的 WETH 记录为 `wrapped`。

## 运行与成本指标

每次评估记录该市场的请求次数、RPC 调用量、读取与写入字节、耗时、重试次数、失败原因，以及复用适用时效内参考价格的次数。采集只观察已经产生的证据契约，不新增扫描、扇出或写库。计数与字节均有上限，防止上游异常把签名评估撑大。

## 验收清单

| 编号 | 用例                      | 通过条件                                                                          |
| ---- | ------------------------- | --------------------------------------------------------------------------------- |
| A1   | 正常数据                  | 三维结果分别展示，来源与时间逐条可见，结论与既有裁决一致                          |
| A2   | 来源缺失                  | 出现 `DATA_UNAVAILABLE`，缺失计数增加，不静默当作通过                             |
| A3   | 数据过期                  | 出现 `DATA_STALE`，过期计数增加                                                   |
| A4   | 同源重复                  | 同一上游的多个渠道只计一个独立来源，`sameSourceDuplicateCount` 大于零             |
| A5   | 资产不匹配                | 出现 `ASSET_OR_MARKET_UNMAPPED`，不按相同名称自动映射                             |
| A6   | 价格冲突                  | 出现 `SOURCE_CONFLICT`，冲突来源单独列出                                          |
| A7   | 价格偏差                  | 出现 `PRICE_DEVIATION`，与证据覆盖不足分别展示                                    |
| A8   | Base 与 Ethereum 参数隔离 | 用 Ethereum 参数评估 Base 市场时给出 `WRONG_CHAIN_PARAMETERS`，结论不降级为可放行 |
| A9   | 仅报价范围                | DEX 场景出现 `SCOPE_QUOTE_ONLY`，明确报价比较通过不等于交易获许可                 |
| A10  | 消息长度                  | 三维区块渲染为单行且有上限，超长时先丢弃该区块，签名报告尾部保留                  |

对应自动化用例：`src/lib/telegram/__tests__/data-catalog.test.ts`、`market-config.test.ts`、`three-dimensional-result.test.ts`、`assessment-metrics.test.ts`、`scenario-assessment.test.ts`，以及 `telegram-bot/test/message-budget.test.mts`。

## 后续阶段

第二阶段与第三阶段已经落地，见 `docs/operations/telegram-market-data-requirements.md`：市场需求逐项核对、其他 EVM 借贷市场复用数据目录的结论、Hyperliquid 与 Aerodrome 的分场景说明，以及按市场记录的真实用量。

涉及签名、回放与授权的变更需要单独的安全评审，本阶段不涉及。
