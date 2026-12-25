import { ArrowLeft, ArrowRight, Check } from 'lucide-react'

export interface TourProgressProps {
  currentIndex: number
  totalSteps: number
  canGoBack: boolean
  isLastStep: boolean
  onBack: () => void
  onNext: () => void
  onSkip: () => void
}

export function TourProgress({
  currentIndex,
  totalSteps,
  canGoBack,
  isLastStep,
  onBack,
  onNext,
  onSkip,
}: TourProgressProps) {
  return (
    <div className="wn-tour-footer">
      <div className="wn-progress-meta">
        <div
          className="wn-progress-segments"
          role="progressbar"
          aria-valuemin={1}
          aria-valuemax={Math.max(1, totalSteps)}
          aria-valuenow={currentIndex + 1}
          aria-label={`Tour progress: step ${currentIndex + 1} of ${totalSteps}`}
        >
          {Array.from({ length: totalSteps }).map((_, idx) => (
            <span
              key={idx}
              className={`wn-segment${idx === currentIndex ? ' active' : idx < currentIndex ? ' done' : ''}`}
            />
          ))}
        </div>
        <span className="wn-step-counter">
          {currentIndex + 1} of {totalSteps}
        </span>
      </div>

      <div className="wn-tour-controls">
        <button
          type="button"
          className="wn-skip-btn"
          onClick={onSkip}
        >
          Skip Tour
        </button>

        <div className="wn-step-nav">
          {canGoBack && (
            <button
              type="button"
              className="wn-back-btn"
              onClick={onBack}
            >
              <ArrowLeft size={15} />
              <span>Back</span>
            </button>
          )}
          <button
            type="button"
            className="wn-next-btn"
            onClick={onNext}
          >
            <span>{isLastStep ? 'Finish' : 'Next'}</span>
            {isLastStep ? <Check size={15} /> : <ArrowRight size={15} />}
          </button>
        </div>
      </div>
    </div>
  )
}
