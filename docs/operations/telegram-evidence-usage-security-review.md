# 单独安全评审：评估依据与背景信息的签名表达

## 范围

用户在私有签名报告中应能区分「哪些观察影响结论，哪些只是背景」。本评审覆盖 `src/lib/telegram/evidence-usage.ts` 与 `src/lib/telegram/assessment-dimensions.ts` 新增的 `evidenceUsage` 字段。公开可分享 receipt 的隐私边界不变，仍不包含评估正文、理由与账户输入。

| 检查项       | 结论                                                                                                                                                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 签名载荷     | `enrichAssessmentWithDimensions` 在 `assessmentHash = keccak256(toBytes(canonical({ scenario, assessment })))` 之前挂载 `evidenceUsage`，因此新评估的哈希覆盖该边界声明。签发与校验两侧使用同一 canonical 序列化；校验端不要求该字段，旧签名评估体按原对象重算哈希并通过验证。 |
| 证据观察行   | 不新增、不删除、不改写 `evidenceContract.observations`；`evidenceReview` 与 `evidenceGate` 输入不变。                                                                                                                                                                          |
| 裁决计算     | 完全不变。`buildEvidenceUsage` 只读已完成的评估体，不计算 verdict、不触发 `BLOCK`、不改变 `insightVerdict` 或 `callerPolicyResult.combinedVerdict`。                                                                                                                           |
| 字段边界     | `verdictInputPaths` 与 `contextOnlyPaths` 全部来自固定词表，按已知字段是否存在决定输出；每个数组上限 24 项，不回显用户文本、提供方名称或自由格式字符串。`unavailableEvidenceGated` 仅由 `evidenceReview.reasons` 的状态与 `evidenceGate.reason` 的模式匹配推导，不参与裁决。   |
| 独立性与用途 | 带 `independenceBasis: 'upstream_group_only'`，与数据目录及逐项核对层一致；明确上游组数不等于经济信息独立，也不把 `dataCatalog` / `marketDataRequirements` / `threeDimensionalResult` / `runtimeMetrics` 伪装成裁决输入。                                                      |
| 授权与回放   | 未变。服务鉴权、密钥注册表、有效期、防重放窗口、扣费与回执逻辑均未改动。                                                                                                                                                                                                       |
| 公开 receipt | 未变。EIP-712 类型化消息仍仅含 `assessmentHash`、`scenario`、`verdict`、`issuedAt`、`validUntil`、`schemaVersion`；公开卡片不暴露 `evidenceUsage` 或任何理由，避免把私有评估用途变成公开信息泄露。                                                                             |

## 回归防线

`src/lib/telegram/__tests__/evidence-usage.test.ts` 锁定：裁决输入与背景层分离、固定词表不回显提供方文本、`DATA_UNAVAILABLE` 门控与价格偏差区分、字段挂载进入 `enrichAssessmentWithDimensions`。`src/lib/telegram/bot-verification.test.ts` 继续覆盖签名与验签链路。
