'use client';

import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';

import type { ServerDashboardData } from '@/lib/home/dashboardData';

const DeferredDashboard = lazy(async () => {
  const dashboardModule = await import('./HomeLiveDashboard');
  return { default: dashboardModule.HomeLiveDashboard };
});

/** Load the live dashboard shortly before it enters the viewport. */
export function DeferredHomeLiveDashboard({
  initialData,
  fallback,
}: {
  initialData: ServerDashboardData;
  fallback: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    if (typeof IntersectionObserver === 'undefined') {
      const frame = window.requestAnimationFrame(() => setShouldLoad(true));
      return () => window.cancelAnimationFrame(frame);
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) {
          setShouldLoad(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px 0px' }
    );
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef}>
      {shouldLoad ? (
        <Suspense fallback={fallback}>
          <DeferredDashboard initialData={initialData} />
        </Suspense>
      ) : (
        fallback
      )}
    </div>
  );
}
