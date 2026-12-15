"use client";

import { useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";

export function NavigationProgress() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const currentRoute = `${pathname}?${searchParams.toString()}`;

  const [navFromRoute, setNavFromRoute] = useState<string | null>(null);
  const [apiPending, setApiPending] = useState(0);
  const [progress, setProgress] = useState(0);
  const [visible, setVisible] = useState(false);

  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const safetyRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const routeRef = useRef(currentRoute);

  useEffect(() => {
    routeRef.current = currentRoute;
  }, [currentRoute]);

  const navigating = navFromRoute !== null && navFromRoute === currentRoute;
  const active = navigating || apiPending > 0;

  // Listen for internal <Link> clicks, browser history navigation, and API activity.
  useEffect(() => {
    const startNavigation = () => {
      setNavFromRoute(routeRef.current);
      if (safetyRef.current) clearTimeout(safetyRef.current);
      safetyRef.current = setTimeout(() => setNavFromRoute(null), 12000);
    };

    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const anchor = target?.closest("a");
      if (!anchor) return;
      if (anchor.target && anchor.target !== "_self") return;
      if (anchor.hasAttribute("download")) return;

      const href = anchor.getAttribute("href");
      if (!href || href.startsWith("#") || href.startsWith("mailto:") || href.startsWith("tel:")) {
        return;
      }

      try {
        const nextUrl = new URL(anchor.href, window.location.href);
        if (nextUrl.origin !== window.location.origin) return;
        const current = window.location.pathname + window.location.search;
        const next = nextUrl.pathname + nextUrl.search;
        if (next === current) return;
        startNavigation();
      } catch {
        // Ignore malformed URLs.
      }
    };

    const onPopState = () => startNavigation();
    const onApiPending = (e: Event) => {
      const detail = (e as CustomEvent<{ count?: number }>).detail;
      setApiPending(detail?.count ?? 0);
    };

    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("melouz:api-pending", onApiPending);

    return () => {
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("melouz:api-pending", onApiPending);
      if (safetyRef.current) clearTimeout(safetyRef.current);
    };
  }, []);

  // Animate progress bar smoothly while active, then complete and fade out.
  useEffect(() => {
    if (startRef.current) {
      clearTimeout(startRef.current);
      startRef.current = null;
    }
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (hideRef.current) {
      clearTimeout(hideRef.current);
      hideRef.current = null;
    }

    if (active) {
      startRef.current = setTimeout(() => {
        setVisible(true);
        setProgress((prev) => (prev > 12 && prev < 85 ? prev : 18));
      }, 0);
      timerRef.current = setInterval(() => {
        setProgress((prev) => {
          if (prev >= 88) return prev;
          const step = prev < 45 ? 10 : prev < 70 ? 5 : 2;
          return Math.min(88, prev + step);
        });
      }, 180);
    } else if (visible) {
      startRef.current = setTimeout(() => {
        setProgress(100);
      }, 0);
      hideRef.current = setTimeout(() => {
        setVisible(false);
        setProgress(0);
      }, 220);
    }

    return () => {
      if (startRef.current) clearTimeout(startRef.current);
      if (timerRef.current) clearInterval(timerRef.current);
      if (hideRef.current) clearTimeout(hideRef.current);
    };
  }, [active, visible]);

  if (!visible) return null;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-x-0 top-0 z-[9999] h-0.5 overflow-hidden bg-transparent"
    >
      <div
        className="h-full bg-primary shadow-[0_0_8px_var(--primary)] transition-[width] duration-200 ease-out"
        style={{ width: `${progress}%` }}
      />
    </div>
  );
}
