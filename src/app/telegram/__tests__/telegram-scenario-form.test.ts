import * as React from 'react';

import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import { scenarioAmountMessage } from '../telegram-scenario-form';
import { TelegramScenarioMiniAppPage } from '../TelegramScenarioMiniAppPage';

describe('scenario amount messages', () => {
  it.each([
    ['collateral', 'collateral', '抵押品'],
    ['debt', 'debt', '债务'],
    ['position', 'position', '仓位'],
    ['margin', 'margin', '保证金'],
    ['swap', 'input', '输入'],
  ] as const)('identifies the %s field in both languages', (field, en, zh) => {
    expect(scenarioAmountMessage('en', field)).toContain(en);
    expect(scenarioAmountMessage('zh', field)).toContain(zh);
  });

  it.each(['en', 'zh'] as const)('includes the venue limit in %s', (locale) => {
    expect(scenarioAmountMessage(locale, 'position', 1000)).toContain('1000');
    expect(scenarioAmountMessage(locale, 'margin', 1000)).toContain('1000');
  });
});

let mockScriptShouldFail = false;
let mockScriptSilent = false;
let mockScriptMounts = 0;

jest.mock('next/script', () => {
  const React = jest.requireActual<typeof React>('react');
  return {
    __esModule: true,
    default: function MockScript({
      onReady,
      onError,
    }: {
      onReady: () => void;
      onError?: () => void;
    }) {
      const ready = React.useRef(onReady);
      const fail = React.useRef(onError);
      React.useEffect(() => {
        mockScriptMounts += 1;
        if (mockScriptShouldFail) fail.current?.();
        else if (!mockScriptSilent) ready.current();
      }, []);
      return null;
    },
  };
});

describe('bilingual scenario forms', () => {
  const sendData = jest.fn();
  beforeEach(() => {
    sendData.mockClear();
    window.Telegram = { WebApp: { platform: 'web', sendData } };
  });
  afterEach(() => {
    delete window.Telegram;
    window.history.replaceState({}, '', '/');
  });

  it.each([
    ['en', 'Lending', 'Perpetuals', 'DEX swap', 'Send inputs to bot'],
    ['zh', '借贷', '永续合约', 'DEX 兑换', '发送参数到 Bot'],
  ] as const)('validates each scenario in %s', async (locale, lending, perps, dex, submit) => {
    window.history.replaceState({}, '', `/telegram?lang=${locale}&tgLaunch=keyboard`);
    render(React.createElement(TelegramScenarioMiniAppPage));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: new RegExp(lending, 'i') })).toBeTruthy()
    );
    for (const [name, field] of [
      [lending, 'collateral'],
      [perps, 'position'],
      [dex, 'swap'],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(name, 'i') }));
      const button = screen.getByRole('button', { name: submit });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      expect(screen.getByText(scenarioAmountMessage(locale, field))).toBeTruthy();
    }
    expect(sendData).not.toHaveBeenCalled();
  });

  it.each(['en', 'zh'] as const)(
    'clears the amount when reversing a swap in %s',
    async (locale) => {
      window.history.replaceState(
        {},
        '',
        `/telegram?scenario=dex_swap&lang=${locale}&tgLaunch=keyboard`
      );
      render(React.createElement(TelegramScenarioMiniAppPage));
      const amount = await screen.findByLabelText(/Input amount|输入数量/);
      fireEvent.change(amount, { target: { value: '0.1' } });
      fireEvent.change(screen.getByLabelText(/Swap direction|兑换方向/), {
        target: { value: 'token1-to-token0' },
      });
      expect(amount).toHaveValue('');
    }
  );
});

describe('bilingual form submissions', () => {
  it.each(['en', 'zh'] as const)(
    'sends valid scenarios and explains Jupiter limits in %s',
    async (locale) => {
      const sendData = jest.fn();
      window.Telegram = { WebApp: { platform: 'web', sendData } };
      const submitName = locale === 'zh' ? '发送参数到 Bot' : 'Send inputs to bot';
      for (const [scenario, fields] of [
        [
          'base_lending',
          [
            [/Estimated collateral value|操作后抵押品总值/, '10000'],
            [/Estimated total debt|操作后债务总额/, '2500'],
          ],
        ],
        [
          'hyperliquid_perps',
          [
            [/Position notional|仓位名义价值/, '1000'],
            [/Margin amount|保证金（美元）/, '500'],
          ],
        ],
        ['dex_swap', [[/Input amount|输入数量/, '0.1']]],
      ] as const) {
        window.history.replaceState(
          {},
          '',
          `/telegram?scenario=${scenario}&lang=${locale}&tgLaunch=keyboard`
        );
        const view = render(React.createElement(TelegramScenarioMiniAppPage));
        const submit = await screen.findByRole('button', { name: submitName });
        await waitFor(() => expect(submit).toBeEnabled());
        for (const [label, value] of fields) {
          fireEvent.change(screen.getByLabelText(label), { target: { value } });
        }
        fireEvent.click(submit);
        expect(JSON.parse(sendData.mock.calls.at(-1)![0]).scenario).toBe(scenario);
        view.unmount();
      }
      window.history.replaceState(
        {},
        '',
        `/telegram?scenario=dex_swap&lang=${locale}&tgLaunch=keyboard`
      );
      const view = render(React.createElement(TelegramScenarioMiniAppPage));
      const network = await screen.findByLabelText(/Network|网络/);
      fireEvent.change(network, { target: { value: 'solana' } });
      fireEvent.change(screen.getByLabelText(/Input amount|输入数量/), {
        target: { value: '0.1' },
      });
      const submit = screen.getByRole('button', { name: submitName });
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      expect(
        screen.getByText(/Required whole number from 1 to 1000|必填整数，范围 1–1000/, {
          selector: 'p[role=status]',
        })
      ).toBeTruthy();
      expect(sendData).toHaveBeenCalledTimes(3);
      fireEvent.change(screen.getByLabelText(/Jupiter quote slippage|Jupiter 报价滑点/), {
        target: { value: '50' },
      });
      fireEvent.click(submit);
      expect(JSON.parse(sendData.mock.calls.at(-1)![0]).input.maxSlippageBps).toBe(50);
      view.unmount();
      delete window.Telegram;
      window.history.replaceState({}, '', '/');
    }
  );
});

describe('mini app bridge recovery', () => {
  beforeEach(() => {
    mockScriptShouldFail = false;
    mockScriptSilent = false;
    mockScriptMounts = 0;
    delete window.Telegram;
  });
  afterEach(() => {
    delete window.Telegram;
    window.history.replaceState({}, '', '/');
  });

  it.each(['en', 'zh'] as const)(
    'offers retry and a text-command fallback when the Telegram script fails in %s',
    async (locale) => {
      mockScriptShouldFail = true;
      window.history.replaceState(
        {},
        '',
        `/telegram?scenario=base_lending&lang=${locale}&tgLaunch=keyboard`
      );
      render(React.createElement(TelegramScenarioMiniAppPage));
      const retryName = locale === 'zh' ? '重试加载表单' : 'Retry loading form';
      const submitName = locale === 'zh' ? '发送参数到 Bot' : 'Send inputs to bot';
      expect(await screen.findByRole('button', { name: retryName })).toBeTruthy();
      expect(screen.getByText(/\/lending borrow WETH USDC 10000 2500/)).toBeTruthy();
      expect(screen.getByRole('button', { name: submitName })).toBeDisabled();

      mockScriptShouldFail = false;
      window.Telegram = { WebApp: { platform: 'web', sendData: jest.fn() } };
      fireEvent.click(screen.getByRole('button', { name: retryName }));
      await waitFor(() => expect(screen.getByRole('button', { name: submitName })).toBeEnabled());
      expect(mockScriptMounts).toBe(2);
    }
  );

  it('uses a client-injected WebApp bridge even when the script callback never fires', async () => {
    mockScriptSilent = true;
    window.Telegram = { WebApp: { platform: 'web', sendData: jest.fn() } };
    window.history.replaceState(
      {},
      '',
      '/telegram?scenario=base_lending&lang=zh&tgLaunch=keyboard'
    );
    render(React.createElement(TelegramScenarioMiniAppPage));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '发送参数到 Bot' })).toBeEnabled()
    );
  });
});
