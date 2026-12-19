import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '../../lib/utils';
import { ActionTransition, type ActionPhase } from '../ActionTransition';
const buttonVariants = cva('ui-button', {
  variants: {
    variant: {
      default: 'button-primary',
      outline: 'button-outline',
      ghost: 'button-ghost',
      destructive: 'button-destructive',
      dangerGhost: 'button-danger-ghost',
    },
    size: { default: '', icon: 'button-icon' },
  },
  defaultVariants: { variant: 'default', size: 'default' },
});
export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  motionKey?: ActionPhase;
}
// A focused button can change action (send → stop, download → cancel)
// before keyup. Repeated Enter must never activate the replacement.
function singleActivation(handler?: React.KeyboardEventHandler<HTMLButtonElement>) {
  return (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'Enter' && event.repeat) {
      event.preventDefault();
      return;
    }
    handler?.(event);
  };
}
/** Change the key for a new action, never for each progress tick. */
export const MotionButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { motionKey: ActionPhase }
>(({ motionKey, children, ...props }, ref) => (
  <button {...props} ref={ref} onKeyDown={singleActivation(props.onKeyDown)} data-action-motion="">
    <ActionTransition inline phase={motionKey}>
      {children}
    </ActionTransition>
  </button>
));
MotionButton.displayName = 'MotionButton';

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, motionKey, ...props }, ref) => {
    const classes = cn(buttonVariants({ variant, size, className }));
    if (asChild) return <Slot className={classes} ref={ref} {...props} onKeyDown={singleActivation(props.onKeyDown)} />;
    if (motionKey !== undefined)
      return <MotionButton className={classes} ref={ref} motionKey={motionKey} {...props} />;
    return <button className={classes} ref={ref} {...props} onKeyDown={singleActivation(props.onKeyDown)} />;
  },
);
Button.displayName = 'Button';
export { Button, buttonVariants };
