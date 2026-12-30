# 单独安全评审：Telegram DEX 路由根因修复

## 范围

本轮修复 3 个中文 DEX 场景评估失败的两个根因：Ethereum/Arbitrum Uniswap 的 QuoterV2 地址被上一次「校验和修正」改坏；Jupiter V2 报价改用 `bps` 拆分权重且路由池不再全部落在 Orca 审核池白名单内。涉及文件：`src/lib/dex/uniswapV3Market.ts`、`src/lib/dex/jupiterRouteStepWeight.ts`、`src/lib/dex/solanaJupiterSwap.ts`、`src/lib/dex/solanaJupiterRoute.ts`、`src/lib/dex/solanaJupiterSwapGuard.ts`、`src/lib/dex/telegramDexAssessment.ts`。

| 检查项       | 结论                                                                                                                                                                                                                                                                                                                                                                           |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 签名载荷     | `TelegramDexAssessment` 顶层结构不变。Jupiter 评估的 `guard.route.steps[]` 由原有展开逻辑带入 `bps` 字段，`quote.route[]` 仍只映射 `label/inputMint/outputMint/percent`（拆分路由的 `percent` 可为小数）。`assessmentHash` 仍覆盖完整评估体，签发与校验两侧使用同一 canonical 序列化；未改动 EIP-712 类型化消息。                                                              |
| 证据观察行   | 不新增、不删除、不改写 `evidenceContract.observations`；EVM 证据仍来自审核池的块锚定报价与 oracle-consensus 基准。                                                                                                                                                                                                                                                             |
| 裁决计算     | EVM 报价只读路径的 `CAUTION` 语义不变。Jupiter quote-only 路径新增 `allowUnreviewedRoutePools` 选项：未审核路由池不再把 guard 判为 `unavailable`，而是记入 `metrics.unknownPools`、追加 `ROUTE_POOLS_NOT_INDIVIDUALLY_REVIEWED` 理由并把 verdict 封顶为 `CAUTION`；永不 `ALLOW`、永不 `executable`。默认（MCP `solana_swap_guard` / `prepare_swap`）仍要求逐池审核，行为不变。 |
| 路由结构校验 | 单跳并行拆分要求全部 step 的 mint 对一致、`bps` 精确合计 10000、`inAmountRaw`/`outAmountRaw` 分别与报价总量一致；线性多跳要求每一跳 `bps=10000` 且 mint 首尾衔接；其余结构（多跳拆分、部分流）失败关闭。                                                                                                                                                                       |
| 地址常量     | `ETHEREUM_UNISWAP_V3_QUOTER_V2` 恢复为链上实际部署的校验和地址 `0x61fFE014bA17989E743c5F6cB21bF9697530B21e`，与 `ETHEREUM_UNISWAP_V3_CODE_IDENTITY.quoterV2` / `UNISWAP_V3_ARBITRUM_CODE_IDENTITY.quoterV2` 的运行时字节码哈希一致；新增回归测试锁定。                                                                                                                         |
| 授权与回放   | 未变。Telegram 服务鉴权、扣费、回放窗口与回执逻辑均未改动；`/api/ops/telegram-dex-probe` 使用既有 `CRON_SECRET` 鉴权，只返回有界 status/verdict/code/elapsedMs，以及仅由大写字母数字下划线组成、最多 8 个的 guard 原因代码（如 `ORACLE_EVIDENCE_UNAVAILABLE`），不返回错误原文、地址或评估正文，不扣费。                                                                       |
| 公开 receipt | 未变。公开回执仍只含签名标识、verdict、哈希、有效期与签名者；路由池未逐池审核的限制只出现在私有评估的 reasons/limitations 中。                                                                                                                                                                                                                                                 |
| 诊断字段     | `SCENARIO_SOURCE_UNAVAILABLE` 对外错误消息不变；仅在 Error 上附加非枚举的 `scenarioReasonCodes`，供受鉴权的 ops 探针读取。Telegram API 路由仍只读取 `error.message` 并映射为同一错误码，响应体不变。                                                                                                                                                                           |

## 回归防线

- `src/lib/dex/__tests__/uniswapV3Market.test.ts`：锁定 Ethereum/Arbitrum 三个 profile 的 QuoterV2 地址。
- `src/lib/dex/__tests__/solanaJupiterSwap.test.ts`、`solanaJupiterRoute.test.ts`：覆盖 `percent: null` + `bps` 的 V2 报价与 bps/percent 冲突拒绝。
- `src/lib/dex/__tests__/solanaJupiterSwapGuard.test.ts`：覆盖拆分路由 bps 校验、quote-only 未审核池封顶 `CAUTION`、默认模式仍 `unavailable`。
- `src/app/api/ops/telegram-dex-probe/__tests__/route.test.ts`：覆盖探针鉴权、4 条路由（含 3 条失败路由）与错误码脱敏。
