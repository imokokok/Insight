# 真实市场对照与 Verdict 观察指标

## 目的与边界

本文件是「验证现有能力的准确性和一致性」的执行口径，不重构 Verdict、不增加第四种状态、不扩展市场与数据源数量。

Insight 的核心声明是：准确表达观察到了什么，以及这些观察能支持多强的结论。协议实际使用的价格、外部参考价格、特定数量下的交易报价回答不同问题；即使数值相近，也不能当作多份独立价格证据。因此验证对象是**语义、来源关系、适用范围与评估用途是否一致**，而不是把测试数量当作真实市场判断质量。

当前只读数据边界（已按代码核对）：Telegram DO 的 assessment history 只保留 scenario、verdict 与 signed receipt URL，不保留评估正文；公开 `/api/v1/feeds` 与 `/api/v1/feeds/freshness` 返回 401；`POST /api/telegram/scenario-assessment` 需要服务签名、扣 `CREDIT_COST.C3` 并写计费/计量状态，不能当只读探针。因此本文件定义采集口径、观察指标与停止条件，**不把尚未采集的结果伪装成实测**。

## 现有可观测字段（不新增埋点）

| 字段                                                                              | 来源                                                                           | 用途                                                                                                                                      |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `threeDimensionalResult.dataAvailability` / `evidenceCoverage` / `riskConclusion` | `src/lib/telegram/three-dimensional-result.ts`                                 | 分开读数可用性、证据覆盖与风险结论，避免把价格检查通过读成完整证据覆盖                                                                    |
| `marketDataRequirements.summary`                                                  | `src/lib/telegram/market-data-requirements.ts`                                 | 五类六态计数、`requiredSatisfied / requiredTotal`、`independentCount`、`independentGroups`、`independenceBasis`                           |
| `dataCatalog.independentSources`                                                  | `src/lib/telegram/data-catalog.ts`                                             | 去重上游组、重复渠道数、未知提供方数，口径与核对层一致                                                                                    |
| `runtimeMetrics`                                                                  | `src/lib/telegram/assessment-metrics.ts`                                       | 有界代理指标：`providerFanout`、`failureReasons`、`reusedReferencePrices`、`distinctPriceUpstreams`、`bounded`；不是真实 RPC/字节计费测量 |
| `evidenceUsage`                                                                   | `src/lib/telegram/evidence-usage.ts`                                           | 私有签名报告中的裁决输入路径、仅背景层路径、`unavailableEvidenceGated`、`publicReceiptScope`                                              |
| `sameBlockOracle` / `providerFanout`                                              | `src/lib/lending/sameBlockOraclePrice.ts`、`src/lib/lending/providerFanout.ts` | 协议同块价格来源身份、对齐结果与真实提供方扇出                                                                                            |

## 对照方法

1. **选样**：先选 1–2 个协议参数明确、公开只读可观察、且真实在用的市场。首批候选：Base Aave WETH/USDC（储备参数、同块 Chainlink feed 身份、健康因子与清算阈值）与 Hyperliquid 主 dex BTC/ETH（oracle price、mark price、index price、保证金档位与账户模式）。不为了覆盖数量增加市场。
2. **同时同输入**：记录 pinned block number、观察时间、源时间、检索时间、完整输入及其来源标记（用户申报 / 公开读取 / 已审配置）。对照协议官方展示或链上可观察状态，不拿另一个时间点的价格补位。
3. **按场景分别对照**：
   - 借贷：协议实际使用的价格与参数、抵押价值、加权清算阈值、债务价值；外部价格只作额外比较，不代替协议清算条件。
   - 永续：mark price、oracle price、index price 与订单簿价格分开；名义金额、保证金档位、全仓/逐仓假设写清。
   - DEX：以具体路由和数量为单位比较报价，区分价格影响与滑点；不同数量不共用结论。
4. **差异分类**：方向一致、方向相反、过度谨慎、无法判断比例过高、同类市场不一致、输入缺失、协议模型差异。每条差异必须写出原因，不能用总通过率掩盖。

## 观察指标

指标均从上述已有字段按观察窗汇总，不凭个别案例改标准。首批真实样本采集前不预设阈值；基线由首批样本确定后记录数据来源与时间窗。

| 指标           | 计算口径                                                                                                           | 解释                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| 过度谨慎率     | `CAUTION` / `BLOCK` 中 `evidenceUsage.unavailableEvidenceGated = true` 的占比                                      | 区分「确实危险」与「系统不知道」；高值说明输入或证据门过紧，而非风险更高 |
| 无法判断比例   | `marketDataRequirements.summary.requiredSatisfied < requiredTotal` 的占比，以及整体 `PARTIAL` / `UNSATISFIED` 占比 | 衡量用户拿到可用判断的比例                                               |
| 同类市场一致性 | 相同协议模型、相近输入下 verdict 与 reason codes 的分布稳定性                                                      | 检查口径是否随市场或时间漂移                                             |
| 方向一致性     | 协议官方可观察状态与 Insight verdict 方向相反的比例，并区分「证据门槛导致」与「输入缺失导致」                      | 检验结论是否与实际协议状态冲突                                           |
| 独立性高估检查 | `independent` 核对项数与 `independentCount` 的差值、`independenceBasis`                                            | 防止把同一 feed 或同一上游重复计成多份独立信息                           |

## Verdict 有条件冻结与重评

当前结论：**不重构 Verdict、不新增第四种状态**。仅在满足以下全部条件时重新评估 Verdict 语义：

- 观察窗不少于 2 周，且至少覆盖 30 个真实评估与 2 个市场；
- 出现以下现象之一且能排除输入缺失与协议模型差异：协议可观察状态与 Insight 结论方向相反并归因于证据门槛；过度谨慎率或无法判断比例持续显著高于首批基线；同类市场出现系统性不一致；
- 差异能定位到具体证据门槛或语义定义，而不是个别样本噪声。

停止条件：若观察窗内方向一致，或差异均可归因于输入缺失、协议模型差异与 fail-closed 设计，则维持 Verdict 不变、不扩市场与数据源，继续按既定口径观察。

## 产品验证信号

市场覆盖数与测试数量不能单独证明评估价值。是否继续加码，按 `docs/product-positioning.md` 的五个信号判断：用户能否说出具体决策、是否重复调用、是否改变流程、是否有真实协议/agent 集成、是否愿意付费。任一信号未出现时，优先修正口径与表达，而不是增加 feed 数量。

## 变更记录

- 2026-12-30：建立对照口径、观察指标与有条件冻结规则；明确当前只读数据边界，不写入未经采集的实测值。
