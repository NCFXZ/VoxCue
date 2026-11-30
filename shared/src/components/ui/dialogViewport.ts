export type ViewBounds = Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'>;

export function dialogViewport(target: HTMLElement, dialog: HTMLDialogElement): ViewBounds {
  const bounds = target.getBoundingClientRect();
  const clip = {
    top: Math.max(0, bounds.top),
    right: innerWidth,
    bottom: innerHeight,
    left: Math.max(0, bounds.left),
  };
  for (
    let parent = target.parentElement;
    parent && dialog.contains(parent);
    parent = parent.parentElement
  ) {
    const style = getComputedStyle(parent);
    const rect = parent.getBoundingClientRect();
    if (/^(auto|scroll|hidden|clip)$/.test(style.overflowX)) {
      clip.left = Math.max(clip.left, rect.left + parent.clientLeft);
      clip.right = Math.min(clip.right, rect.left + parent.clientLeft + parent.clientWidth);
    }
    if (/^(auto|scroll|hidden|clip)$/.test(style.overflowY)) {
      clip.top = Math.max(clip.top, rect.top + parent.clientTop);
      clip.bottom = Math.min(clip.bottom, rect.top + parent.clientTop + parent.clientHeight);
    }
  }
  if (dialog.hasAttribute('data-overlay-header')) {
    const heading = dialog.querySelector<HTMLElement>(':scope > .dialog-heading');
    if (heading) clip.top = Math.max(clip.top, heading.getBoundingClientRect().bottom);
  }
  return clip;
}
