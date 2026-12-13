# Telegram 四场景验收记录

本清单用于确认当前受支持范围内的借贷、永续、DEX 和预测市场流程是否真实可用。仓库测试、部署健康检查和用户验收是不同证据；没有填写运行记录的项目一律视为 **未验收**。

本清单不要求新增协议、市场或路由。配置清单以代码为准：借贷和永续看 [`scenario-capabilities.ts`](../../src/lib/telegram/scenario-capabilities.ts)，DEX 看 [`scenario-profiles.ts`](../../src/lib/telegram/scenario-profiles.ts)，预测市场范围和限制看 [`telegram-bot/README.md`](../../telegram-bot/README.md)。

## 发布基线

每轮验收先记录 Web 和 Bot 的实际生产版本。健康检查成功只证明服务可响应，不证明 Telegram 私聊流程通过。

| 项目                                  | 记录   |
| ------------------------------------- | ------ |
| 验收日期和时间（Asia/Shanghai）       | 未运行 |
| Web release SHA / 部署运行            | 未记录 |
| Telegram Worker SHA / 版本 / 流量比例 | 未记录 |
| Worker health 结果                    | 未记录 |
| 验收环境与账户类型                    | 未记录 |
| 验收人及证据位置                      | 未记录 |

## 共用验收路径

记录每项为 `PASS`、`FAIL`、`BLOCKED` 或 `NOT RUN`。若失败，附脱敏的运行 ID、时间、错误类别和账本结果；不要把 Telegram 用户 ID、地址、完整表单 JSON 或聊天内容复制到记录中。

| ID  | 用例                                 | 通过条件                                                                          | 状态 / 证据 |
| --- | ------------------------------------ | --------------------------------------------------------------------------------- | ----------- |
| C1  | 缺少必填项、非法值、超出支持范围     | 没有启动评估、没有静默默认值、没有扣费；提示用户回到对应表单                      | NOT RUN     |
| C2  | 报价过期、来源超时或来源不可用       | 不把旧报价说成新报价；说明数据缺口和下一步；没有可信评估时不保留扣费              | NOT RUN     |
| C3  | 账户积分不足                         | 费用和余额原因清楚；评估未启动；账本没有该次使用扣费                              | NOT RUN     |
| C4  | 费用变化、确认过期或确认按钮重复使用 | 旧确认不能重复运行；显示如何刷新表单或报价；账本至多一笔使用记录                  | NOT RUN     |
| C5  | 签名报告正常交付                     | Telegram 私聊收到摘要和完整报告；摘要中的结论、原因、输入依据和证据时间与报告一致 | NOT RUN     |
| C6  | 分享收据验证                         | 正常链接能核验对应 schema 和受信签名者；篡改、未知签名者和过期收据被正确区分      | NOT RUN     |
| C7  | 评估已扣费但 Telegram 报告发送失败   | 冲正与原扣费一一对应、可重复请求但不重复入账；用户收到明确余额核对指引            | NOT RUN     |
| C8  | 重复投递同一个 Telegram update       | 不运行第二次评估、不重复扣费，也不冲正先前成功交付的结果                          | NOT RUN     |
| C9  | 用户独立完成流程                     | 用户无需口头帮助即可完成；能说清结果含义、证据边界和下一步                        | NOT RUN     |
| C10 | 复用与付费意愿                       | 分开记录再次评估、真实购买积分/付费和口头意愿；免费额度消耗不算付费证据           | NOT RUN     |

## 场景与配置覆盖

先为每个当前展示的配置留一条成功路径；失败路径按数据适配器和平台类别覆盖，避免把每种错误与每个资产做全组合。保存配置 ID、预期结果、实际 verdict、证据时间、账单结果和可脱敏的收据引用。

| 场景     | 必须覆盖的配置边界                                                                                        | 额外通过条件                                                                                               | 状态 / 证据 |
| -------- | --------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ----------- |
| 借贷     | `TELEGRAM_LENDING_PROTOCOLS` 中展示的每个协议/链；有市场 ID、市场地址、仅供给或抵押金库要求的配置分别验证 | 明确区分用户填写的假设仓位与可选公开仓位读取；不可用读取不冒充真实账户分析                                 | NOT RUN     |
| 永续     | `TELEGRAM_PERP_VENUES` 中每个 venue 和其受支持市场族；包含 HIP-3 范围上限                                 | 缺少 margin tier、盘口或独立预言机证据时如实给出 CAUTION/UNKNOWN；不暗示已提交订单                         | NOT RUN     |
| DEX      | `TELEGRAM_DEX_PROFILE_IDS` 每条展示路由；quote-only 全部覆盖，guarded 只测带 Guard 配置的路由             | 核对报价期限、适用滑点、用户上限、路由模式和收款地址绑定；没有支持的 Guard 配置时不得出现 guarded 入口     | NOT RUN     |
| 预测市场 | Polymarket、Kalshi、HIP-4；每个平台各测单个市场/合约及其支持的互斥组关系                                  | 关联或未知关系不合并；Kalshi 源报价时间缺口和 HIP-4 组中间价限制在结果中可见；不输出事件概率或最终结算判断 | NOT RUN     |

## 单次运行记录

复制本段为每个运行批次填写。推荐记录内部运行 ID，不记录私人聊天内容或地址。

```text
Case / batch ID:
Scenario and profile:
Web SHA:
Telegram Worker SHA / version:
Started at (Asia/Shanghai):
Expected result:
Actual verdict and user-visible message:
Evidence source/time and freshness caveat:
Charge ledger reference / amount:
Refund ledger reference / amount, if applicable:
Signed receipt schema and verification outcome:
User completed without coaching: yes / no
User could explain scope and next step: yes / no
Would repeat at displayed price: yes / no / unsure
Actual paid top-up or assessment observed: yes / no
Evidence artifact location (redacted):
Status: NOT RUN / PASS / FAIL / BLOCKED
Follow-up:
```

## 扩大开放前的判定

- 所有当前展示的配置都有成功路径证据；共用失败场景和各数据适配器的关键故障路径均通过。
- 扣费、冲正、重复 update 和报告交付能与账本逐笔对应。
- 每种收据类型在生产 Web 发布版本上实测通过。
- 用户在无口头提示下完成流程，并能复述评估边界。
- 复用率和付费意愿基于实际行为分别报告；证据不足时继续标记为未知，不以代码完成度替代。
