'use client';

import { Suspense, useState, useMemo, useRef } from 'react';

import dynamic from 'next/dynamic';
import Image from 'next/image';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';

import { Menu } from 'lucide-react';

import { Button } from '@/components/ui/Button';
import { useKeyboardShortcuts } from '@/hooks/ui/useKeyboardShortcuts';
import { INSIGHT_TELEGRAM_BOT_URL } from '@/lib/telegram/botLink';

import {
  DropdownMenu,
  MegaMenu,
  MobileDrawer,
  navigationConfig,
  workspaceNavigationConfig,
} from './navigation';
import {
  isNavigationGroupActive,
  isNavigationLinkActive,
} from './navigation/isNavigationLinkActive';
import { isWorkspacePath } from './navigation/routeModes';
import { type NavGroup, type NavStructure } from './navigation/types';
import { SearchButton } from './search/SearchButton';

const GlobalSearch = dynamic(() => import('./search').then((m) => m.GlobalSearch), { ssr: false });
const AuthNavigation = dynamic(
  () => import('./navigation/AuthNavigation').then((m) => m.AuthNavigation),
  { ssr: false }
);

export default function Navbar() {
  return (
    <Suspense fallback={<NavbarContent currentSearch="" />}>
      <NavbarSearchAware />
    </Suspense>
  );
}

function NavbarSearchAware() {
  const searchParams = useSearchParams();

  return <NavbarContent currentSearch={searchParams.toString()} />;
}

function NavbarContent({ currentSearch }: { currentSearch: string }) {
  const pathname = usePathname();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isOpsOwner, setIsOpsOwner] = useState(false);
  const mobileMenuTriggerRef = useRef<HTMLButtonElement>(null);

  const currentPath = useMemo(() => {
    if (!pathname) return '/';
    const pathWithoutQuery = pathname.split('?')[0];
    return pathWithoutQuery;
  }, [pathname]);
  const isWorkspace = isWorkspacePath(currentPath);
  const navItems: NavStructure = isWorkspace ? workspaceNavigationConfig : navigationConfig;
  const isActive = (href: string) => {
    return isNavigationLinkActive(href, currentPath, currentSearch);
  };

  useKeyboardShortcuts(
    isWorkspace
      ? [
          {
            key: 'k',
            metaKey: true,
            handler: () => setIsSearchOpen(true),
            preventDefault: true,
          },
          {
            key: 'k',
            ctrlKey: true,
            handler: () => setIsSearchOpen(true),
            preventDefault: true,
          },
        ]
      : []
  );

  return (
    <>
      <nav className="site-navbar sticky top-0 z-40 border-b border-slate-900/10">
        <div className="mx-auto max-w-[1600px] px-4 sm:px-8 lg:px-10">
          <div className="flex h-16 justify-between">
            <div className="flex items-center">
              <Link href="/" className="group flex flex-shrink-0 items-center gap-2.5">
                <Image
                  src="/logos/insight-glacier-cut.svg"
                  alt="Insight Logo"
                  width={28}
                  height={34}
                  priority
                  className="h-[34px] w-auto"
                />
                <div className="leading-none">
                  <div className="font-display text-xl font-bold tracking-[-0.04em] text-slate-950 transition-colors group-hover:text-primary-700">
                    Insight
                  </div>
                  <div className="mt-1 hidden font-mono text-[8px] uppercase tracking-[0.24em] text-slate-400 xl:block">
                    {isWorkspace ? 'Insight workspace' : 'Oracle intelligence'}
                  </div>
                </div>
              </Link>
            </div>

            <div className="hidden lg:flex items-center justify-center space-x-0.5">
              {navItems.map((navItem) => {
                if ('items' in navItem) {
                  const group = navItem as NavGroup;
                  const isGroupActive =
                    (group.href
                      ? isNavigationLinkActive(group.href, currentPath, currentSearch)
                      : false) || isNavigationGroupActive(group.items, currentPath, currentSearch);

                  if (group.megaMenu) {
                    return (
                      <MegaMenu
                        key={group.id}
                        group={group}
                        isActive={isGroupActive}
                        currentPath={currentPath}
                        currentSearch={currentSearch}
                      />
                    );
                  }

                  return (
                    <DropdownMenu
                      key={group.id}
                      group={group}
                      isActive={isGroupActive}
                      currentPath={currentPath}
                      currentSearch={currentSearch}
                    />
                  );
                }

                const item = navItem;
                const active = isActive(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    className={`relative flex items-center border-b-2 px-3 py-2 text-sm font-medium transition-colors duration-200 ${
                      active
                        ? 'border-primary-600 text-primary-700'
                        : 'border-transparent text-gray-600 hover:border-slate-300 hover:text-primary-700'
                    }`}
                  >
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </div>

            <div className="flex items-center gap-1">
              {isWorkspace ? <SearchButton onClick={() => setIsSearchOpen(true)} /> : null}

              <AuthNavigation
                onOpsOwnerChange={setIsOpsOwner}
                variant={isWorkspace ? 'workspace' : 'marketing'}
              />

              {isWorkspace ? (
                <Link
                  href="/"
                  className="hidden items-center justify-center border border-slate-900/15 bg-white/50 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:border-blue-600 hover:text-blue-700 lg:inline-flex"
                >
                  Back to website
                </Link>
              ) : (
                <a
                  href={INSIGHT_TELEGRAM_BOT_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hidden items-center justify-center border border-blue-700 bg-blue-700 px-3 py-2 text-xs font-semibold text-white transition-colors hover:border-slate-950 hover:bg-slate-950 lg:inline-flex"
                >
                  Try the Telegram Bot
                </a>
              )}

              <Button
                variant="ghost"
                size="icon"
                onClick={() => setIsMobileMenuOpen(true)}
                className="lg:hidden"
                aria-label="Open menu"
                aria-expanded={isMobileMenuOpen}
                aria-controls="mobile-navigation-drawer"
                ref={mobileMenuTriggerRef}
              >
                <Menu className="w-6 h-6" />
              </Button>
            </div>
          </div>
        </div>

        <MobileDrawer
          isOpen={isMobileMenuOpen}
          onClose={() => setIsMobileMenuOpen(false)}
          navStructure={navItems}
          currentPath={currentPath}
          currentSearch={currentSearch}
          isOpsOwner={isOpsOwner}
          triggerRef={mobileMenuTriggerRef}
          primaryAction={
            isWorkspace
              ? { href: '/', label: 'Back to website' }
              : { href: INSIGHT_TELEGRAM_BOT_URL, label: 'Try the Telegram Bot' }
          }
          accountAction={{ href: '/login', label: 'Sign in' }}
        />
      </nav>

      {isWorkspace ? (
        <GlobalSearch isOpen={isSearchOpen} onClose={() => setIsSearchOpen(false)} />
      ) : null}
    </>
  );
}
