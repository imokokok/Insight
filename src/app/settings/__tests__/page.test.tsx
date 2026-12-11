import React from 'react';

import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import { useUser, useAuthLoading, useAuthInitialized } from '@/stores/authStore';

import SettingsPage from '../page';

jest.mock('next/navigation', () => ({
  useRouter: jest.fn(() => ({
    push: jest.fn(),
  })),
  usePathname: jest.fn(() => '/settings'),
}));

jest.mock('@/stores/authStore', () => ({
  useUser: jest.fn(),
  useAuthLoading: jest.fn(),
  useAuthInitialized: jest.fn(),
}));

interface SettingsLayoutProps {
  children: React.ReactNode;
  activeTab: string;
  onTabChange: (tab: string) => void;
}

jest.mock('@/components/settings', () => ({
  SettingsLayout: ({ children, activeTab, onTabChange }: SettingsLayoutProps) => (
    <div data-testid="settings-layout">
      <div data-testid="active-tab">{activeTab}</div>
      <button onClick={() => onTabChange('preferences')}>Change Tab</button>
      {children}
    </div>
  ),
  ProfilePanel: () => <div data-testid="profile-panel">Profile Panel</div>,
  PreferencesPanel: () => <div data-testid="preferences-panel">Preferences Panel</div>,
  DataManagementPanel: () => <div data-testid="data-panel">Data Panel</div>,
}));

jest.mock('@/components/settings/TelegramConnectionCard', () => ({
  TelegramConnectionCard: () => <div data-testid="telegram-connection-card" />,
}));

const mockUseUser = useUser as jest.Mock;
const mockUseAuthLoading = useAuthLoading as jest.Mock;
const mockUseAuthInitialized = useAuthInitialized as jest.Mock;

describe('SettingsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState(null, '', '/settings');
  });

  it('should show loading state when auth is loading', () => {
    mockUseAuthLoading.mockReturnValue(true);
    mockUseAuthInitialized.mockReturnValue(false);
    mockUseUser.mockReturnValue(null);

    render(<SettingsPage />);

    expect(screen.queryByTestId('settings-layout')).not.toBeInTheDocument();
  });

  it('should show loading state when not initialized', () => {
    mockUseAuthLoading.mockReturnValue(false);
    mockUseAuthInitialized.mockReturnValue(false);
    mockUseUser.mockReturnValue(null);

    render(<SettingsPage />);

    expect(screen.queryByTestId('settings-layout')).not.toBeInTheDocument();
  });

  it('should render settings page when user is authenticated', async () => {
    mockUseAuthLoading.mockReturnValue(false);
    mockUseAuthInitialized.mockReturnValue(true);
    mockUseUser.mockReturnValue({ id: 'user-1', email: 'test@example.com' });

    render(<SettingsPage />);

    await waitFor(() => {
      expect(screen.getByTestId('settings-layout')).toBeInTheDocument();
    });
  });

  it('should render profile panel by default', async () => {
    mockUseAuthLoading.mockReturnValue(false);
    mockUseAuthInitialized.mockReturnValue(true);
    mockUseUser.mockReturnValue({ id: 'user-1' });

    render(<SettingsPage />);

    await waitFor(() => {
      expect(screen.getByTestId('profile-panel')).toBeInTheDocument();
    });
  });

  it('should show active tab', async () => {
    mockUseAuthLoading.mockReturnValue(false);
    mockUseAuthInitialized.mockReturnValue(true);
    mockUseUser.mockReturnValue({ id: 'user-1' });

    render(<SettingsPage />);

    await waitFor(() => {
      expect(screen.getByTestId('active-tab')).toHaveTextContent('profile');
    });
  });

  it('keeps the selected tab in the URL', async () => {
    mockUseAuthLoading.mockReturnValue(false);
    mockUseAuthInitialized.mockReturnValue(true);
    mockUseUser.mockReturnValue({ id: 'user-1' });

    render(<SettingsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Change Tab' }));

    expect(screen.getByTestId('active-tab')).toHaveTextContent('preferences');
    expect(window.location.search).toBe('?tab=preferences');
  });

  it('opens the tab requested by a deep link', async () => {
    window.history.replaceState(null, '', '/settings?tab=preferences');
    mockUseAuthLoading.mockReturnValue(false);
    mockUseAuthInitialized.mockReturnValue(true);
    mockUseUser.mockReturnValue({ id: 'user-1' });

    render(<SettingsPage />);

    await waitFor(() => {
      expect(screen.getByTestId('active-tab')).toHaveTextContent('preferences');
      expect(screen.getByTestId('preferences-panel')).toBeInTheDocument();
    });
  });
});
