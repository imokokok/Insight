import { metadata } from '../layout';

jest.mock('@/components/AppInitializer', () => ({
  AppInitializer: ({ children }: { children: React.ReactNode }) => children,
}));

jest.mock('@/components/error-boundary', () => ({
  ErrorBoundary: ({ children }: { children: React.ReactNode }) => children,
}));

jest.mock('@/components/Footer', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('@/components/Navbar', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('@/providers/QueryProvider', () => ({
  QueryProvider: ({ children }: { children: React.ReactNode }) => children,
}));

describe('RootLayout', () => {
  describe('Metadata', () => {
    it('should export correct metadata', () => {
      expect(metadata.title).toBe('Insight — Oracle Transparency & Risk Intelligence for DeFi');
      expect(metadata.description).toContain(
        'Understand oracle evidence and risk before decisions are made'
      );
    });
  });
});
