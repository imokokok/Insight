'use client';

import Image from 'next/image';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

import {
  TwitterIcon,
  GitHubIcon,
  DiscordIcon,
  TelegramIcon,
  DocumentationIcon,
  EmailIcon,
} from './icons/SocialIcons';
import { isWorkspacePath } from './navigation/routeModes';

const PLATFORM_LINKS = [
  ['Platform overview', '/platform'],
  ['Oracle Evidence', '/platform/oracle-evidence'],
  ['Decision Integrity', '/platform/decision-integrity'],
  ['Risk Intelligence', '/platform/risk-intelligence'],
] as const;

const USE_CASE_LINKS = [
  ['Lending', '/solutions/lending'],
  ['Perpetuals', '/solutions/perpetuals'],
  ['DEX Swaps', '/solutions/dex-swaps'],
  ['Prediction Markets · Limited Beta', '/solutions/prediction-markets'],
] as const;

const RESOURCE_LINKS = [
  ['Developer overview', '/developers', DocumentationIcon],
  ['REST API', '/api', DocumentationIcon],
  ['AI / MCP', '/ai', DocumentationIcon],
  ['Guard SDK', '/sdk', DocumentationIcon],
  ['Documentation', '/docs', DocumentationIcon],
  ['API Reference', '/docs/api', DocumentationIcon],
  ['Trust and methodology', '/trust', DocumentationIcon],
  ['Verify evidence', '/verify', DocumentationIcon],
  ['Insight pricing', '/pricing', DocumentationIcon],
  ['GitHub', 'https://github.com/imokokok/Insight', GitHubIcon],
] as const;

const SOCIAL_LINKS = [
  ['Email', '/contact', EmailIcon],
  ['Twitter', 'https://x.com/imokokok27', TwitterIcon],
  ['Discord', 'https://discord.gg/YSNgebjBqh', DiscordIcon],
  ['Telegram', 'https://t.me/+6_HoDnRoDK0zNWI1', TelegramIcon],
] as const;

function FooterLinkGroup({
  index,
  title,
  links,
}: {
  index: string;
  title: string;
  links: ReadonlyArray<readonly [string, string]>;
}) {
  return (
    <nav className="evidence-footer-group" aria-label={title}>
      <p>
        <span>{index}</span> {title}
      </p>
      <ul>
        {links.map(([label, href]) => (
          <li key={href}>
            <Link href={href}>{label}</Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export default function Footer() {
  const pathname = usePathname();
  const isWorkspace = isWorkspacePath(pathname ?? '/');

  if (isWorkspace) {
    return (
      <footer className="border-t border-slate-900/10 bg-[#f8f7f4] px-5 py-6 text-sm text-slate-500 sm:px-8 lg:px-12">
        <div className="mx-auto flex max-w-[1440px] flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <Link href="/" className="font-display font-semibold text-slate-900 hover:text-blue-700">
            Insight{' '}
            <span className="font-mono text-[10px] font-medium uppercase tracking-[0.12em] text-slate-400">
              Workspace
            </span>
          </Link>
          <nav aria-label="Workspace resources" className="flex flex-wrap gap-x-5 gap-y-2">
            <Link href="/" className="hover:text-blue-700">
              Back to website
            </Link>
            <Link href="/developers" className="hover:text-blue-700">
              Developers
            </Link>
            <Link href="/pricing" className="hover:text-blue-700">
              Insight pricing
            </Link>
            <Link href="/privacy" className="hover:text-blue-700">
              Privacy
            </Link>
            <Link href="/terms" className="hover:text-blue-700">
              Terms
            </Link>
          </nav>
        </div>
      </footer>
    );
  }

  return (
    <footer className="evidence-footer">
      <div className="evidence-footer-frame">
        <div className="evidence-footer-ruler" aria-hidden="true">
          <span>Insight / Oracle intelligence</span>
          <span>Evidence to decision</span>
          <span>2026</span>
        </div>

        <div className="evidence-footer-lead">
          <Link href="/" className="evidence-footer-brand" aria-label="Insight home">
            <Image
              src="/logos/insight-glacier-cut.svg"
              alt="Insight Logo"
              width={36}
              height={45}
              className="h-[45px] w-auto"
            />
            <span>Insight</span>
          </Link>
          <div>
            <p className="instrument-label">A clearer basis for decisions</p>
            <h2>Oracle evidence. Explainable assessment.</h2>
            <p>
              Oracle transparency and risk intelligence for DeFi teams, applications, and agents.
            </p>
          </div>
        </div>

        <div className="evidence-footer-index">
          <FooterLinkGroup index="01" title="Platform" links={PLATFORM_LINKS} />
          <FooterLinkGroup index="02" title="Use cases" links={USE_CASE_LINKS} />

          <nav className="evidence-footer-group" aria-label="Resources">
            <p>
              <span>03</span> Resources
            </p>
            <ul>
              {RESOURCE_LINKS.map(([label, href, Icon]) => (
                <li key={label}>
                  {href.startsWith('http') ? (
                    <a href={href} target="_blank" rel="noopener noreferrer">
                      <Icon aria-hidden="true" />
                      {label}
                    </a>
                  ) : (
                    <Link href={href}>
                      <Icon aria-hidden="true" />
                      {label}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </nav>
        </div>

        <div className="evidence-footer-social">
          <p>Signal channels</p>
          <div>
            {SOCIAL_LINKS.map(([label, href, Icon]) => {
              const isExternal = href.startsWith('http');
              const content = (
                <>
                  <Icon aria-hidden="true" />
                  <span>{label}</span>
                </>
              );
              return isExternal ? (
                <a
                  key={label}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={label}
                >
                  {content}
                </a>
              ) : (
                <Link key={label} href={href} aria-label={label}>
                  {content}
                </Link>
              );
            })}
          </div>
        </div>

        <div className="evidence-footer-legal">
          <p>© 2026 Insight. All rights reserved.</p>
          <nav aria-label="Legal">
            <Link href="/privacy">Privacy Policy</Link>
            <Link href="/terms">Terms of Service</Link>
            <Link href="/refund">Refund Policy</Link>
            <Link href="/contact">Contact</Link>
          </nav>
          <p>Review the evidence and scope before relying on an assessment.</p>
        </div>
      </div>
    </footer>
  );
}
