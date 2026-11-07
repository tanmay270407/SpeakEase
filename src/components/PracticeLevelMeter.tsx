import { PRACTICE_LEVEL_STEPS, calculatePracticeLevel } from '../lib/practiceLevel';

interface PracticeLevelMeterProps {
  metrics?: {
    repetitions?: number | null;
    pauses?: number | null;
    prolongations?: number | null;
    speech_rate?: number | string | null;
    duration?: number | null;
    wordCount?: number | null;
  } | null;
  practiceLevel?: string | null;
  supportiveInsight?: string | null;
  className?: string;
}

export function PracticeLevelMeter({
  metrics,
  practiceLevel,
  supportiveInsight,
  className = '',
}: PracticeLevelMeterProps) {
  let result = calculatePracticeLevel(metrics);

  // Fallback to restored practiceLevel from session record if metrics object isn't full
  if (
    (!result || result.level === 'Not enough data yet') &&
    practiceLevel &&
    practiceLevel !== 'Not enough data yet'
  ) {
    const stepIdx = PRACTICE_LEVEL_STEPS.indexOf(practiceLevel as any);
    if (stepIdx !== -1) {
      const score = stepIdx + 1;
      let desc = 'Based on automated speech parameters for this session.';
      if (score === 4)
        desc = 'Steady pacing and smooth speech flow observed during this practice session.';
      else if (score === 3)
        desc = 'Good speech control with minor hesitations observed.';
      else if (score === 2)
        desc = 'Consistent practice will help build pacing and reduce pauses.';
      else if (score === 1)
        desc = 'Focus on relaxed breathing and taking your time between sentences.';

      result = {
        level: practiceLevel as any,
        score,
        description: desc,
      };
    }
  }

  if (!result) {
    return null;
  }

  const isInsufficient = result.score === 0 || result.level === 'Not enough data yet';
  const activeIndex = isInsufficient ? -1 : Math.max(0, Math.min(3, result.score - 1));

  return (
    <div
      id="practice-level-meter"
      className={`p-6 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-4 ${className}`}
    >
      {/* Header */}
      <div className="flex items-baseline justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-slate-900">Practice Progress</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Session fluency and pacing indicator
          </p>
        </div>
        <span
          id="practice-level-badge"
          className="text-sm font-semibold text-indigo-600 shrink-0"
        >
          {result.level}
        </span>
      </div>

      {/* Simple 4-Step Segmented Progress Indicator */}
      <div className="space-y-2 pt-1">
        <div className="grid grid-cols-4 gap-2" role="progressbar" aria-valuenow={result.score} aria-valuemin={1} aria-valuemax={4}>
          {PRACTICE_LEVEL_STEPS.map((stepName, idx) => {
            const isFilled = !isInsufficient && idx <= activeIndex;
            const isCurrent = !isInsufficient && idx === activeIndex;
            return (
              <div key={stepName} className="space-y-1.5">
                <div
                  className={`h-2 rounded-full transition-colors duration-200 ${
                    isFilled ? 'bg-indigo-600' : 'bg-slate-100'
                  }`}
                />
                <span
                  className={`block text-[11px] truncate ${
                    isCurrent
                      ? 'font-semibold text-slate-900'
                      : 'font-normal text-slate-400'
                  }`}
                >
                  {stepName}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Short Encouraging Explanation */}
      <div className="pt-2 border-t border-slate-100 space-y-1.5">
        <p className="text-sm text-slate-700 leading-relaxed">
          {supportiveInsight || result.description}
        </p>
        <p className="text-xs text-slate-400">
          Automated practice guidance to support your daily routine — not a medical diagnosis.
        </p>
      </div>
    </div>
  );
}
