import Image from 'next/image';
import Link from 'next/link';

import { ArrowDown, ArrowRight, ArrowUpRight } from 'lucide-react';

export function HomeHero() {
  return (
    <section
      className="ice-hero home-hero relative isolate overflow-hidden"
      aria-labelledby="home-title"
    >
      <Image
        src="/design-concepts/insight-blue-glacier-home-sample-v5.png"
        alt="A translucent blue glacier revealing the layers beneath its surface"
        fill
        priority
        sizes="100vw"
        className="ice-hero-object object-cover"
      />
      <div className="ice-hero-wash absolute inset-0" />
      <div className="ice-hero-grain absolute inset-0" />

      <div className="home-hero-inner relative mx-auto max-w-[1440px] px-5 sm:px-8 lg:px-12">
        <div className="home-hero-topline home-hero-reveal home-hero-reveal-1">
          <span>INSIGHT / ORACLE TRANSPARENCY &amp; RISK INTELLIGENCE</span>
          <span>THE EVIDENCE BENEATH THE PRICE</span>
        </div>

        <div className="home-hero-main">
          <div className="home-hero-copy">
            <p className="home-hero-overline home-hero-reveal home-hero-reveal-1">
              See what a price depends on
            </p>
            <h1 id="home-title" className="home-hero-reveal home-hero-reveal-2">
              Go beneath
              <br />
              <span>the price.</span>
            </h1>
            <p className="home-hero-description home-hero-reveal home-hero-reveal-3">
              Insight reveals the oracle sources, their agreement, and their freshness, then turns
              that evidence into an explainable assessment before a person or agent acts.
            </p>
            <div className="home-hero-actions home-hero-reveal home-hero-reveal-4">
              <Link href="/platform/oracle-evidence" className="home-hero-primary">
                Explore Oracle Evidence <ArrowRight aria-hidden="true" />
              </Link>
              <Link href="/platform/decision-integrity" className="home-hero-secondary">
                See how decisions are assessed <ArrowUpRight aria-hidden="true" />
              </Link>
            </div>
          </div>

          <div className="home-hero-artnote home-hero-reveal home-hero-reveal-4" aria-hidden="true">
            <span>THE EVIDENCE PATH</span>
            <i />
            <strong>
              Source.
              <br />
              Signal.
              <br />
              Decision.
            </strong>
          </div>
        </div>

        <a className="home-hero-scroll" href="#insight-platform">
          EXPLORE THE PLATFORM <ArrowDown aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}
