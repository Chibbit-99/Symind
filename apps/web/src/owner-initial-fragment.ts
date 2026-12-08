const eligibleFragments = new Set(['#inbox', '#school-goal', '#canvas-connection', '#activity', '#calendar-preview']);

const interference = [
  'pointerdown', 'mousedown', 'click', 'keydown', 'beforeinput', 'input', 'touchstart', 'wheel',
  'scroll', 'focusin', 'blur', 'hashchange', 'popstate', 'visibilitychange', 'pagehide',
];

/** Finish the initial native fragment scroll once, only after untouched passive authorization. */
export function watchInitialOwnerFragment() {
  const { href, hash } = location;
  const timing = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const pristine = () => document.visibilityState === 'visible' && document.hasFocus() &&
    (document.activeElement === document.body || document.activeElement === document.documentElement) &&
    window.scrollX === 0 && window.scrollY === 0 && !navigator.userActivation?.hasBeenActive &&
    document.getSelection()?.isCollapsed !== false;
  if (!eligibleFragments.has(hash) || timing?.type !== 'navigate' || !pristine()) return () => {};

  const nav = document.getElementById('desk-nav');
  const target = document.getElementById(hash.slice(1));
  const link = nav?.querySelector(`a[href="${hash}"]`);
  if (!nav?.hidden || !target?.hidden || !link) return () => {};

  const observation = new AbortController();
  const cancel = () => observation.abort();
  const listenerOptions = { capture: true, passive: true, signal: observation.signal };
  for (const type of interference) window.addEventListener(type, cancel, listenerOptions);

  return (authorized: boolean) => {
    if (observation.signal.aborted) return;
    cancel();
    if (!authorized || location.href !== href || !pristine() || nav.hidden ||
      !nav.contains(link) || link.getAttribute('href') !== hash ||
      !target.isConnected || document.getElementById(hash.slice(1)) !== target ||
      target.closest('[hidden], [inert], [aria-hidden="true"]') || target.getClientRects().length === 0 ||
      getComputedStyle(target).visibility !== 'visible') return;
    // Match native fragment alignment through scroll-margin without moving keyboard focus.
    target.scrollIntoView({ behavior: 'instant', block: 'start', inline: 'nearest' });
  };
}
