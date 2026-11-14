import { Link } from "react-router-dom";
import { ArrowRight, Clock, Sparkles } from "lucide-react";
import { Button } from "./ui/Button";
import { getExerciseDetailsById } from "../data/exerciseDetailsData";

export interface RecommendedPracticeProps {
  practiceFocus?: string | null;
  recommendedExercise?: string | null;
  suggestedDurationMinutes?: number | null;
  explanation?: string | null;
  patientFeedback?: string | null;
  observations?: Array<{ type: string; description: string }> | null;
  isSlpApproved?: boolean;
}

export function RecommendedPracticeCard({
  practiceFocus,
  recommendedExercise,
  suggestedDurationMinutes,
  explanation,
  isSlpApproved = false,
}: RecommendedPracticeProps) {
  const targetExercise = getExerciseDetailsById(recommendedExercise);
  const effectiveExerciseTitle =
    targetExercise?.title ||
    recommendedExercise ||
    practiceFocus ||
    "Easy Onset & Gentle Voicing";
  const effectiveDuration =
    suggestedDurationMinutes && suggestedDurationMinutes > 0
      ? suggestedDurationMinutes
      : targetExercise?.estimatedDurationSeconds
      ? Math.max(1, Math.round(targetExercise.estimatedDurationSeconds / 60))
      : 3;
  const effectiveExplanation =
    explanation ||
    targetExercise?.clinicalPurpose ||
    "Taking a slow, relaxed breath before each phrase helps keep your voice steady and comfortable.";

  return (
    <div className="p-6 rounded-2xl border border-slate-200/80 bg-white shadow-2xs space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-medium text-indigo-600">
          <Sparkles className="w-4 h-4 shrink-0" />
          <span>{isSlpApproved ? "SLP-Approved Next Practice" : "AI-Suggested Next Practice"}</span>
        </div>
        <span
          className={`text-[11px] font-medium px-2 py-0.5 rounded-full border ${
            isSlpApproved
              ? "bg-teal-50 text-teal-800 border-teal-200"
              : "bg-indigo-50 text-indigo-700 border-indigo-200"
          }`}
        >
          {isSlpApproved ? "Reviewed & Approved by SLP" : "AI Guidance"}
        </span>
      </div>

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1.5 max-w-xl">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2 className="text-lg font-semibold text-slate-900">
              {effectiveExerciseTitle}
            </h2>
            <span className="inline-flex items-center gap-1 text-xs text-slate-500 font-mono tabular-nums">
              <Clock className="w-3.5 h-3.5 text-slate-400" />
              {effectiveDuration} min
            </span>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed">
            {effectiveExplanation}
          </p>
        </div>

        <Link
          to={targetExercise ? `/exercises/${targetExercise.id}` : `/practice`}
          className="w-full sm:w-auto shrink-0"
        >
          <Button className="w-full sm:w-auto bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm h-11 px-6 rounded-xl shadow-2xs gap-2 whitespace-nowrap">
            <span>Start Practice</span>
            <ArrowRight className="w-4 h-4" />
          </Button>
        </Link>
      </div>
    </div>
  );
}
