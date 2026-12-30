'use client';

import { createContext, useContext, type ReactNode } from 'react';

export type SettingsLocale = 'en' | 'zh';

const chinese: Record<string, string> = {
  Profile: '个人资料',
  Preferences: '偏好设置',
  Data: '数据',
  'API Keys': 'API 密钥',
  Billing: '账单',
  'Identity & security': '身份与安全',
  'Your default view': '默认视图',
  'Export & retention': '导出与保留',
  'Scoped access': '访问范围',
  'Credits & usage': '积分与用量',
  'Know the cost of access.': '查看访问费用',
  'Review your plan, credit capacity, and usage from one accountable place.':
    '在此查看套餐、积分余额和使用情况。',
  'Your plan and capacity': '套餐与积分',
  'Insight / Account': 'Insight / 账户',
  'Control surface — 14': '账户设置',
  'Account / Control': '账户 / 设置',
  'Identity → Capacity': '身份与积分',
  'Current control': '当前设置',
  total: '项',
  'Account settings': '账户设置',
  'Account settings sections': '账户设置栏目',
  'Control index': '设置目录',
  'Five clear controls. One place to manage your account.': '在此管理账户设置。',
  'Account state': '账户状态',
  'Manage your subscription, usage, and billing': '管理订阅、用量和账单',
  expires: '到期',
  'Usage for': '用量统计',
  'key — credit-metered': '密钥，按积分计费',
  'Current plan': '当前套餐',
  Annual: '年度',
  Monthly: '月度',
  subscription: '订阅',
  "Crypto payments don't auto-renew — renew manually before expiry":
    '加密货币付款不会自动续订，请在到期前手动续订',
  'No active subscription — add credits (pay-as-you-go) or subscribe for a monthly credit allowance. Every feature is unlocked to paying users.':
    '当前没有有效订阅。可以按需充值，或订阅以获得每月积分。付费用户可使用全部功能。',
  'Your annual payment is pending confirmation. Enter the Payment ID from your NOWPayments receipt if the payment has not appeared here yet.':
    '年度付款正在等待确认。如果付款尚未显示，请输入 NOWPayments 收据中的付款编号。',
  'Your monthly payment is pending confirmation. Enter the Payment ID from your NOWPayments receipt if the payment has not appeared here yet.':
    '月度付款正在等待确认。如果付款尚未显示，请输入 NOWPayments 收据中的付款编号。',
  'Payment ID': '付款编号',
  'From NOWPayments receipt': '来自 NOWPayments 收据',
  Renew: '续订',
  Subscribe: '订阅',
  'Checking…': '正在检查…',
  "I've paid": '我已付款',
  Retry: '重试',
  Date: '日期',
  'No active subscription plan found to renew': '没有可续订的有效套餐',
  'Failed to start top-up checkout': '无法启动充值结算',
  'Failed to start renewal checkout': '无法启动续订结算',
  'Credit wallet': '积分钱包',
  'Prepaid credits, spent per call by metering class (C1–C4)':
    '预付积分，按计量类别（C1–C4）逐次扣费',
  'Available balance': '可用余额',
  'reserved in-flight': '处理中冻结',
  'Top up credits': '充值积分',
  'No subscription required — a positive balance unlocks every endpoint and MCP tool.':
    '无需订阅，有可用积分即可使用所有接口和 MCP 工具。',
  'Pending top-ups': '待确认充值',
  created: '创建于',
  'Payment pending — enter the Payment ID from your NOWPayments receipt if needed.':
    '付款待确认。如有需要，请输入 NOWPayments 收据中的付款编号。',
  'Recent activity': '近期活动',
  'Credit top-up': '积分充值',
  'Monthly allowance': '每月额度',
  'Credit allowance': '积分发放',
  Refund: '退款',
  'Credit refund': '积分退款',
  'Assessment charge': '评估扣费',
  'Credit adjustment': '积分调整',
  'API call': 'API 调用',
  'View full credit history': '查看完整积分流水',
  'Hide full credit history': '收起完整积分流水',
  'One Insight balance shared across supported usage. API key monthly budgets are additional limits.':
    '支持的使用场景共用一个 Insight 积分余额。API 密钥月度预算为额外限制。',
  'Loading credit history…': '正在加载积分流水…',
  'No credit activity yet.': '暂无积分流水。',
  'Insight account': 'Insight 账户',
  Receipt: '回执',
  'Load more': '加载更多',
  'Your API keys': '你的 API 密钥',
  Unlimited: '无限制',
  'Monthly budget (credits)': '月度预算（积分）',
  Save: '保存',
  Edit: '编辑',
  'Calls per day (last 7 days)': '每日调用量（最近 7 天）',
  'Calls by endpoint': '按接口统计调用量',
  'No usage in the last 7 days. Make some API calls to see analytics here.':
    '最近 7 天暂无用量。调用 API 后可在此查看统计。',
  'This key is charged per call from your credit wallet (C1–C4). See your balance and top up in Settings → Billing.':
    '此密钥的每次调用均从积分钱包扣费（C1–C4）。可在设置的账单页面查看余额并充值。',
  active: '有效',
  past_due: '已逾期',
  canceled: '已取消',
  incomplete: '待完成',
  'Failed to load billing data': '无法加载账单数据',
  'Failed to start renewal': '无法启动续订',
  'Failed to check payment': '无法检查付款',
  'Payment confirmed — your subscription is now active': '付款已确认，订阅已生效',
  'Payment confirmed — credits added to your wallet': '付款已确认，积分已到账',
  'Failed to start top-up': '无法启动充值',
  'Could not load credit history': '无法加载积分流水',
  'Failed to load usage': '无法加载用量',
  'Failed to save budget': '无法保存预算',
  'Budget must be a positive number': '预算必须为正数',
};

const LocaleContext = createContext<SettingsLocale>('en');

export function SettingsLocaleProvider({
  locale,
  children,
}: {
  locale: SettingsLocale;
  children: ReactNode;
}) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useSettingsText() {
  const locale = useContext(LocaleContext);
  return {
    locale,
    t: (text: string) => (locale === 'zh' ? (chinese[text] ?? text) : text),
  };
}
