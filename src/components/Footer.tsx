'use client';

import Image from 'next/image';
import Link from 'next/link';

import { INSIGHT_TELEGRAM_BOT_URL } from '@/lib/telegram/botLink';

import {
  TwitterIcon,
  GitHubIcon,
  DiscordIcon,
  TelegramIcon,
  DocumentationIcon,
  EmailIcon,
} from './icons/SocialIcons';

const SOLUTION_LINKS = [
  ['Lending', '/solutions/lending'],
  ['Perpetuals', '/solutions/perpetuals'],
  ['DEX Swaps', '/solutions/dex-swaps'],
  ['Prediction Markets · Limited Beta', '/solutions/prediction-markets'],
] as const;

const RESOURCE_LINKS = [
  ['Coverage & evidence', '/coverage', DocumentationIcon],
  ['Trust and methodology', '/trust', DocumentationIcon],
  ['Verify evidence', '/verify', DocumentationIcon],
  ['Insight pricing', '/pricing', DocumentationIcon],
  ['Telegram Bot', INSIGHT_TELEGRAM_BOT_URL, TelegramIcon],
  ['GitHub', 'https://github.com/imokokok/Insight', GitHubIcon],
] as const;

const DEVELOPER_LINKS = [
  ['Developer overview', '/developers'],
  ['REST API', '/api'],
  ['AI / MCP', '/ai'],
  ['Guard SDK', '/sdk'],
  ['Agent Skills', '/developers#agent-skills'],
  ['Documentation', '/docs'],
] as const;

const SOCIAL_LINKS = [
  ['Email', '/contact', EmailIcon],
  ['Twitter', 'https://x.com/imokokok27', TwitterIcon],
  ['Discord', 'https://discord.gg/YSNgebjBqh', DiscordIcon],
  ['Telegram community', 'https://t.me/+6_HoDnRoDK0zNWI1', TelegramIcon],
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
          <FooterLinkGroup index="01" title="Solutions" links={SOLUTION_LINKS} />
          <FooterLinkGroup index="02" title="Developers" links={DEVELOPER_LINKS} />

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
