import { Component, createRef, type ReactNode } from 'react';
import { continuedTiming, runningMotion } from './ui/motion-continuation';
import { prepareVisualSnapshot } from './ui/visual-snapshot';

export type ActionPhase = string | number | boolean;

interface Props {
  children: ReactNode;
  phase: ActionPhase | undefined;
  inline?: boolean;
  className?: string;
}

interface Snapshot {
  width: number;
  caption?: HTMLElement;
  cancelling: boolean;
}

// A hover fade or disabled button can dim a caption through its ancestors.
function visibleOpacity(label: HTMLElement, root: HTMLElement) {
  if (getComputedStyle(label).visibility !== 'visible') return 0;
  let opacity = 1;
  for (let node: HTMLElement | null = label; node && node !== root; node = node.parentElement) {
    opacity *= Number(getComputedStyle(node).opacity);
  }
  return opacity;
}

/** Keep one live control. Only its outgoing artwork survives the React commit. */
export class ActionTransition extends Component<Props> {
  private readonly container = createRef<HTMLSpanElement>();
  private readonly overlay = createRef<HTMLSpanElement>();
  private widthMotion?: Animation;
  private travel = 0;
  private entering?: Animation;

  private control() {
    const root = this.container.current!;
    if (this.props.inline) return root.parentElement!;
    return root.querySelector('button') ?? (root.firstElementChild as HTMLElement);
  }

  private liveCaption(control: HTMLElement) {
    return this.props.inline
      ? this.container.current
      : control.querySelector<HTMLElement>('.action-caption, .confirm-delete-idle');
  }

  getSnapshotBeforeUpdate(previous: Props): Snapshot | null {
    // Progress ticks and the cancel guard must not replay a phase change.
    if (previous.phase === this.props.phase) return null;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return null;
    const control = this.control();
    const width = control.getBoundingClientRect().width;
    // A reserved slot has width but no visible action to transition from.
    if (!width || getComputedStyle(control).visibility !== 'visible') return null;
    // An inline caption already inherits the button's disabled opacity.
    const root = this.props.inline ? control : this.container.current!;
    const labels = this.props.inline
      ? [this.container.current!]
      : [
          ...control.querySelectorAll<HTMLElement>(
            '.action-caption, .download-button-cancel, .confirm-delete-idle, .confirm-delete-confirm',
          ),
        ];
    const [visible] = labels
      .map((label) => ({ label, opacity: visibleOpacity(label, root) }))
      .sort((a, b) => b.opacity - a.opacity);
    if (!visible?.opacity) return { width, cancelling: false };
    const { label, opacity } = visible;
    const cancelling = label.classList.contains('download-button-cancel');
    const style = getComputedStyle(label);
    const caption = document.createElement('span');
    caption.className = 'action-caption';
    caption.style.color = style.color;
    caption.style.opacity = String(opacity);
    caption.style.gap = style.gap;
    for (const child of label.childNodes) caption.append(child.cloneNode(true));
    prepareVisualSnapshot([...caption.querySelectorAll('*')]);
    return { width, caption, cancelling };
  }

  componentDidUpdate(previous: Props, _state: unknown, before: Snapshot | null) {
    if (previous.phase === this.props.phase) return;
    // A hidden control or a switch to reduced motion can interrupt a previous phase.
    if (!before) return this.stopMotion();
    const control = this.control();
    const running = runningMotion(this.widthMotion, [this.travel]);
    this.widthMotion?.cancel();
    this.entering?.cancel();
    const style = getComputedStyle(control);
    const duration = style.getPropertyValue('--button-morph-duration').trim();
    const timing = {
      duration: Number.parseFloat(duration) * (duration.endsWith('ms') ? 1 : 1000) || 220,
      easing:
        style.getPropertyValue('--button-morph-easing').trim() || 'cubic-bezier(0.2, 0, 0, 1)',
    };
    const width = control.getBoundingClientRect().width;
    if (!width) return this.stopMotion();
    this.travel = width - before.width;
    if (Math.abs(this.travel) > 0.5) {
      this.widthMotion = control.animate(
        [
          { width: `${before.width}px`, minWidth: '0' },
          { width: `${width}px`, minWidth: '0' },
        ],
        continuedTiming(timing, running, [this.travel]),
      );
    }

    const overlay = this.overlay.current;
    if (!overlay || (before.cancelling && control.matches('.download-button'))) return;
    const live = this.liveCaption(control);
    if (live) {
      const delay = timing.duration * Number(style.getPropertyValue('--fade-in-delay-share'));
      this.entering = live.animate(
        [
          { opacity: 0, translate: '0 var(--button-morph-shift)' },
          { opacity: 1, translate: '0 0' },
        ],
        { ...timing, delay, duration: timing.duration - delay, fill: 'backwards' },
      );
    }
    const { caption } = before;
    if (!caption) return;
    overlay.replaceChildren(caption);
    const exit = caption.animate(
      [
        { opacity: caption.style.opacity },
        { opacity: 0, translate: '0 calc(-1 * var(--button-morph-shift))' },
      ],
      { ...timing, duration: timing.duration * Number(style.getPropertyValue('--fade-out-share')) },
    );
    const remove = () => caption.remove();
    void exit.finished.then(remove, remove);
  }

  private stopMotion() {
    this.widthMotion?.cancel();
    this.entering?.cancel();
    this.overlay.current?.replaceChildren();
  }

  componentWillUnmount() {
    this.stopMotion();
  }

  render() {
    const { children, inline, className } = this.props;
    const exit = <span ref={this.overlay} className="action-exit" aria-hidden="true" inert />;
    if (inline)
      return (
        <>
          <span ref={this.container} className="action-caption">
            {children}
          </span>
          {exit}
        </>
      );
    return (
      <span
        ref={this.container}
        className={className ? `action-transition ${className}` : 'action-transition'}
      >
        {children}
        {exit}
      </span>
    );
  }
}
