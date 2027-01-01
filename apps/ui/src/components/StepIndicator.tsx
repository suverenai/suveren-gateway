import { useNavigate } from 'react-router-dom';

const STEP_LABELS = ['Scope & Limits', 'Intent', 'Sign'];
/** The first step's id (the wizard's `?step=` and `currentStep`): ids start at 2, the circles the person sees at 1. */
const FIRST_STEP = 2;

/** The wizard's steps by what they hold: the id a link navigates to (`?step=`). */
export const WIZARD_STEP = { limits: FIRST_STEP, intent: FIRST_STEP + 1, sign: FIRST_STEP + 2 } as const;

/** The number the person sees in the step's circle, for a step id: the same rule the indicator draws with. */
export function shownStepNumber(step: number): number {
  return step - FIRST_STEP + 1;
}

interface Props {
  currentStep: number; // 2-4: scope+limits, intent, authorize
  onStepClick?: (step: number) => void;
  /** A give under way: no step and no Cancel can be pressed (owner decision 2026-12-30: the form is locked while giving). */
  disabled?: boolean;
}

/**
 * Wizard progress: equal-width columns, circle + label centred in each,
 * connector drawn as a pseudo-element at circle-centre height and stopping
 * short of the circle rings (see .wizard-step::before). The previous
 * inline-flex version centred the connector on circle+label and hung it off
 * the label's edge, so it sat too low and ran into the current step's ring.
 */
export function StepIndicator({ currentStep, onStepClick, disabled = false }: Props) {
  const navigate = useNavigate();

  return (
    <div className="wizard-progress">
      <ol className="wizard-steps">
        {STEP_LABELS.map((label, i) => {
          const step = i + FIRST_STEP;
          const isCompleted = step < currentStep;
          const isCurrent = step === currentStep;
          // The connector into this step is "done" once the previous step is.
          const reached = step - 1 < currentStep;
          const clickable = isCompleted && !!onStepClick && !disabled;
          return (
            <li
              key={step}
              className={`wizard-step${reached ? ' reached' : ''}`}
              aria-current={isCurrent ? 'step' : undefined}
            >
              <button
                type="button"
                className={`step-circle${isCompleted ? ' completed' : ''}${isCurrent ? ' current' : ''}`}
                onClick={clickable ? () => onStepClick(step) : undefined}
                disabled={!clickable}
                aria-label={`${label}${isCompleted ? ' (done)' : isCurrent ? ' (current)' : ''}`}
              >
                {isCompleted ? '✓' : shownStepNumber(step)}
              </button>
              <span className={`step-label-text${isCurrent ? ' current' : isCompleted ? ' completed' : ''}`}>
                {label}
              </span>
            </li>
          );
        })}
      </ol>
      <button
        type="button"
        className="btn btn-ghost btn-sm wizard-cancel"
        onClick={() => navigate('/mandates?new=1')}
        disabled={disabled}
      >
        Cancel
      </button>
    </div>
  );
}
