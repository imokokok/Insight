# Telegram 评估三维结果

本文件描述 2026-12-31 精简后的 Telegram 评估三维结果展示结构。

精简后底层只保留实际投入使用的评估路径，已移除未接入生产展示或裁决的独立报告层（市场配置目录、数据目录、逐项核对、分场景说明、运行指标与证据用途边界）。保留的 `threeDimensionalResult` 直接由签名评估和证据契约生成，用于让用户分清「数据是否取得」「证据是否核验」「结论为什么受限」。

价格检查通过与 3/3 VERIFIED 不混为一谈：0/3 VERIFIED 表示关键证据尚未独立核验，不代表缺少三个价格 feed。

## 代码位置

| 模块                                            | 职责                                                     |
| ----------------------------------------------- | -------------------------------------------------------- |
| `src/lib/telegram/three-dimensional-result.ts`  | 三维结果、机器可读原因码、中文/英文单行渲染              |
| `src/lib/telegram/scenario-assessment.ts`       | 评估完成时直接挂载 `threeDimensionalResult` 到签名评估体 |
| `telegram-bot/src/telegram-evidence-summary.ts` | 按用户语言渲染三维结果摘要                               |
| `telegram-bot/src/message-budget.ts`            | Telegram 消息长度预算，超限时优先舍弃三维区块            |

## 三个维度

| 维度       | 字段                                      | 含义                                                                 |
| ---------- | ----------------------------------------- | -------------------------------------------------------------------- |
| 数据可用性 | `threeDimensionalResult.dataAvailability` | 已取得 / 缺失 / 过期；只从证据契约观察行统计                         |
| 证据覆盖   | `threeDimensionalResult.evidenceCoverage` | `VERIFIED` / `SOURCE_REPORTED` / `UNMAPPED` 等状态与 `allowEligible` |
| 风险结论   | `threeDimensionalResult.riskConclusion`   | `ALLOW` / `CAUTION` / `BLOCK`，附机器可读原因码与中英文原因说明      |

受支持的原因码：`DATA_UNAVAILABLE`、`ASSET_OR_MARKET_UNMAPPED`、`DATA_STALE`、`SOURCE_CONFLICT`、`PRICE_DEVIATION`、`SCOPE_QUOTE_ONLY`、`INSUFFICIENT_EVIDENCE_COVERAGE`。

## 中英文显示

Telegram Bot 支持简体中文与英文，可通过 Bot 内语言菜单切换。三维结果摘要、原因说明、范围限制、按钮与回调提示均按用户语言输出；服务侧生成的说明保持英文原文，中文显示时由 `telegram-bot/src/assessment-localization.ts` 翻译，未翻译条目会明确提示查看完整评估说明，不静默丢弃信息。

## 回归防线

对应测试：`src/lib/telegram/__tests__/three-dimensional-result.test.ts`、`scenario-assessment.test.ts`、`telegram-bot/test/message-budget.test.mts`、`telegram-bot/test/telegram-evidence-summary.test.mts`、`telegram-bot/test/assessment-localization.test.mts`。
