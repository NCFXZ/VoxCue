// Only the panel boxes grow. Fonts, controls, spacing and the notice area keep
// their normal size, so a larger window exposes more text instead of zooming it.
// The toolbar, frame padding and gaps take 96px. The other 90px show two
// single-line notices and half of the next one.
const chromeHeight = 186;
export const interviewLayout = {
  transcriptWidth: 420,
  answerWidth: 600,
  panelHeight: 500,
  gap: 16,
  padding: 12,
  chromeHeight,
  minimumScale: 0.75,
  collapsedWidth: 420,
  collapsedHeight: 72,
  // Folding removes the panels and one gap. Notices can arrive while folded.
  collapsedWithNoticesHeight: chromeHeight - 14,
} as const;

export function interviewPanelWidth(transcriptVisible = true) {
  return interviewLayout.answerWidth + (transcriptVisible ? interviewLayout.transcriptWidth : 0);
}

export function interviewCanvas(transcriptVisible = true, collapsed = false, scale = 1) {
  return collapsed
    ? {
        width: interviewLayout.collapsedWidth,
        height: interviewLayout.collapsedHeight,
      }
    : {
        width:
          interviewLayout.padding * 2 +
          interviewPanelWidth(transcriptVisible) * scale +
          (transcriptVisible ? interviewLayout.gap : 0),
        height: interviewLayout.chromeHeight + interviewLayout.panelHeight * scale,
      };
}

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export function interviewToolbarPoint(bounds: Pick<Bounds, 'x' | 'y' | 'width'>) {
  return { x: Math.round(bounds.x + bounds.width / 2), y: bounds.y + 24 };
}
export function fitInterviewBounds(
  anchor: Bounds,
  area: Bounds,
  desiredScale: number,
  transcriptVisible = true,
  collapsed = false,
) {
  const fixed = interviewCanvas(transcriptVisible, false, 0);
  const originalCenter = anchor.x + anchor.width / 2;
  const center =
    originalCenter > area.x && originalCenter < area.x + area.width
      ? originalCenter
      : area.x + area.width / 2;
  // Preserve the anchor for ordinary resizing. After dragging a folded toolbar
  // to an edge, move only far enough to fit the minimum usable panels.
  const availableWidth = 2 * Math.min(center - area.x, area.x + area.width - center);
  const availableHeight = area.y + area.height - Math.max(area.y, anchor.y);
  const fit = (width: number, height: number) => Math.min(
    (width - fixed.width) / interviewPanelWidth(transcriptVisible),
    (height - fixed.height) / interviewLayout.panelHeight,
  );
  const minimum = Math.max(0, Math.min(interviewLayout.minimumScale, fit(area.width, area.height)));
  const scale = Math.max(minimum, Math.min(desiredScale, fit(availableWidth, availableHeight)));
  const canvas = interviewCanvas(transcriptVisible, collapsed, scale);
  const width = Math.min(area.width, Math.round(canvas.width)),
    height = Math.min(area.height, Math.round(canvas.height));
  const requiredHeight = collapsed ? interviewLayout.collapsedWithNoticesHeight : height;
  const top = Math.max(area.y, Math.min(anchor.y, area.y + area.height - requiredHeight));
  // Symmetric integer deltas avoid accumulating a pixel on hide/show cycles.
  const left =
    originalCenter === center
      ? anchor.x + Math.trunc((anchor.width - width) / 2)
      : center - width / 2;
  return {
    x: Math.round(Math.max(area.x, Math.min(left, area.x + area.width - width))),
    y: Math.round(top),
    width,
    height,
  };
}

export function draggedInterviewScale(
  scale: number,
  dx: number,
  dy: number,
  edge: 'left' | 'right',
  transcriptVisible: boolean,
) {
  const width = interviewPanelWidth(transcriptVisible) / 2;
  const height = interviewLayout.panelHeight;
  const horizontal = dx * (edge === 'right' ? 1 : -1);
  return scale + (horizontal * width + dy * height) / (width ** 2 + height ** 2);
}
