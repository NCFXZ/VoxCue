const gutterProperties = ['--scrollbar-inline-inset', '--scrollbar-inline-end', '--scrollbar-inline-size'] as const;
const pixels = (value: string) => Number.parseFloat(value) || 0;

/** Measure occupied tracks, excluding padding and borders, in whole device pixels. */
export function measureScrollbarGutter(node: HTMLElement, entry?: ResizeObserverEntry): number {
  const style = getComputedStyle(node);
  const border = pixels(style.borderLeftWidth) + pixels(style.borderRightWidth);
  const outer = entry?.borderBoxSize?.[0]?.inlineSize;
  const inner = entry?.contentBoxSize?.[0]?.inlineSize;
  const occupied = outer !== undefined && inner !== undefined
    ? outer - inner - border - pixels(style.paddingLeft) - pixels(style.paddingRight)
    : node.offsetWidth - node.clientWidth - border;
  const ratio = globalThis.devicePixelRatio || 1;
  return Math.max(0, Math.round(occupied * ratio)) / ratio;
}

/** Physical left/right reservations let padding preserve safe-area insets in either direction. */
export function syncScrollbarGutter(node: HTMLElement, occupied = measureScrollbarGutter(node)): void {
  const style = getComputedStyle(node);
  const total = Number.isFinite(occupied) ? Math.max(0, occupied) : 0;
  const left = style.scrollbarGutter?.includes('both-edges') ? total / 2 : style.direction === 'rtl' ? total : 0;
  const values = [left, total - left, total];
  gutterProperties.forEach((property, index) => {
    const value = values[index] + 'px';
    if (node.style.getPropertyValue(property) !== value) node.style.setProperty(property, value);
  });
}

/** Observe the small set of actual scrollports, including dialogs added after startup. */
export function installScrollbarGutters(selector: string): () => void {
  const nodes = new Set<HTMLElement>();
  const occupied = new WeakMap<HTMLElement, number>();
  let disposed = false;
  const resize = new ResizeObserver(entries => {
    for (const entry of entries) {
      const node = entry.target as HTMLElement;
      if (!nodes.has(node)) continue;
      const size = measureScrollbarGutter(node, entry);
      occupied.set(node, size);
      syncScrollbarGutter(node, size);
    }
  });
  const refresh = () => {
    if (disposed) return;
    const current = new Set(document.querySelectorAll<HTMLElement>(selector));
    for (const node of nodes) if (!current.has(node)) {
      resize.unobserve(node);
      occupied.delete(node);
      nodes.delete(node);
    }
    for (const node of current) {
      if (!nodes.has(node)) {
        nodes.add(node);
        resize.observe(node);
      }
      syncScrollbarGutter(node, occupied.get(node));
    }
  };
  const viewport = () => {
    for (const node of nodes) occupied.delete(node);
    refresh();
  };
  // Running before paint also gives newly mounted scrollports their initial compensation.
  const changes = new MutationObserver(refresh);
  changes.observe(document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'dir', 'open'],
  });
  window.addEventListener('resize', viewport);
  refresh();
  return () => {
    if (disposed) return;
    disposed = true;
    changes.disconnect();
    resize.disconnect();
    window.removeEventListener('resize', viewport);
    for (const node of nodes) for (const property of gutterProperties) node.style.removeProperty(property);
    nodes.clear();
  };
}
