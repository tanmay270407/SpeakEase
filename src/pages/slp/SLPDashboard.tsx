import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "../../components/ui/Card";
import { Badge } from "../../components/ui/Badge";
import { supabase } from "../../lib/supabase";
import { useAuth } from "../../contexts/AuthContext";
import { usePortalSync } from "../../contexts/PortalSyncContext";
import { Users, FileText, Activity, Clock, ChevronRight, Search, UserPlus, Inbox, Sparkles, ArrowRight, Video } from "lucide-react";
import { formatDuration } from "../../lib/utils";
import { getExerciseDetailsById } from "../../data/exerciseDetailsData";
import { Avatar } from "../../components/Avatar";
import { CardSkeleton } from "../../components/ui/Skeleton";
import {
  calculateFluencyScore,
  calculateVerifiedSpeakingRate,
  extractSupportedPatternCounts,
  extractReliableSpokenWordCount,
} from "../../lib/practiceFluency";

export function SLPDashboard() {
  const { profile } = useAuth();
  const { pendingIncomingRequestCount } = usePortalSync();
  const [loading, setLoading] = useState(true);
  
  const [slpId, setSlpId] = useState<string | null>(null);
  const [patientCount, setPatientCount] = useState(0);
  const [pendingRequestsCount, setPendingRequestsCount] = useState(0);
  const [sessionCount, setSessionCount] = useState(0);
  const [totalPracticeSeconds, setTotalPracticeSeconds] = useState(0);
  const [needsReviewSessions, setNeedsReviewSessions] = useState<any[]>([]);
  const [inactivePatients, setInactivePatients] = useState<any[]>([]);
  const [recentSessions, setRecentSessions] = useState<any[]>([]);
  const [speechMetrics, setSpeechMetrics] = useState<any[]>([]);

  useEffect(() => {
    async function loadDashboard() {
      try {
        setLoading(true);
        if (!profile?.id) return;

        // 1. Get SLP ID
        const { data: slpData } = await (supabase.from('slps') as any)
          .select('id')
          .eq('user_id', profile.id)
          .single();

        if (!slpData) return;
        setSlpId(slpData.id);

        // 2. Fetch Active Assigned Patients from Supabase
        const { data: assignments } = await (supabase.from('patient_assignments') as any)
          .select('patient_id, profiles!patient_assignments_patient_id_fkey(full_name, avatar_url)')
          .eq('slp_id', slpData.id)
          .eq('status', 'ACTIVE');
        
        const patientIds = Array.from(new Set((assignments || []).map((a: any) => a.patient_id)));
        setPatientCount(patientIds.length);

        // 3. Check pending received connection requests
        const { count: reqCount } = await (supabase.from('connection_requests') as any)
          .select('id', { count: 'exact', head: true })
          .eq('receiver_id', profile.id)
          .eq('status', 'pending');
        setPendingRequestsCount(reqCount || 0);

        // 4. Fetch Patient Practice Sessions
        if (patientIds.length > 0) {
          const { data: allPatientSessions } = await (supabase.from('sessions') as any)
            .select(`
              id,
              created_at,
              duration,
              review_status,
              analysis_status,
              practice_focus,
              recommended_exercise,
              recommended_duration,
              ai_analysis,
              user_id,
              exercise_id,
              exercises ( name ),
              profiles!sessions_user_id_fkey ( full_name, avatar_url )
            `)
            .in('user_id', patientIds)
            .order('created_at', { ascending: false });
          
          const validSessions = allPatientSessions || [];
          setSessionCount(validSessions.length);
          const totalSec = validSessions.reduce((acc: number, s: any) => acc + (Number(s.duration) || 0), 0);
          setTotalPracticeSeconds(totalSec);

          // Sessions needing review (any non-reviewed session)
          const reviewSessions = validSessions.filter((s: any) => s.review_status !== 'REVIEWED');
          setNeedsReviewSessions(reviewSessions);
          setRecentSessions(validSessions);

          // Calculate inactive patients (> 7 days without practice)
          const sevenDaysAgo = new Date();
          sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
          const inactive = (assignments || []).filter((a: any) => {
            const pSessions = validSessions.filter((s: any) => s.user_id === a.patient_id);
            if (pSessions.length === 0) return true;
            return new Date(pSessions[0].created_at) < sevenDaysAgo;
          });
          setInactivePatients(inactive);

          // 5. Fetch speech metrics and AI observations for recent sessions
          const sessionIds = validSessions.slice(0, 10).map((s: any) => s.id);
          const [metricsRes, obsRes] = await Promise.all([
            (supabase.from('speech_metrics') as any)
              .select('*')
              .in('session_id', sessionIds),
            (supabase.from('ai_observations') as any)
              .select('*')
              .in('session_id', sessionIds),
          ]);
          const metricsMap = new Map<string, any>((metricsRes.data || []).map((m: any) => [m.session_id, m.metrics || m]));
          const obsMap = new Map<string, any>((obsRes.data || []).map((o: any) => [o.session_id, o]));

          const formattedMetrics = validSessions.slice(0, 10).map((sess: any) => {
            const m: any = metricsMap.get(sess.id);
            const o: any = obsMap.get(sess.id);
            const ai = o?.ai_analysis || (o?.practice_focus ? o : null) || sess.ai_analysis || null;
            const patterns = extractSupportedPatternCounts(ai, m);
            const transcript = sess.transcript || o?.transcript || ai?.transcript || m?.transcript || "";
            const wordCount = extractReliableSpokenWordCount({ transcriptText: transcript, aiWordCount: ai?.speechRate?.wordCount });
            const dur = Number(sess.duration) || 0;
            const activeSpeechSec =
              ai?.speechTiming?.activeSpeechDurationSec ??
              ai?.acousticAnalysis?.activeSpeechDurationSec ??
              null;
            const pauseCount =
              Number(ai?.pauseMeasurements?.pauseCount ?? m?.pauses ?? ai?.pauses?.count ?? 0) || 0;
            const isDirectAudio =
              ai?.pipelineMode === 'direct_audio' ||
              ai?.acousticAnalysis?.pipelineMode === 'direct_audio' ||
              activeSpeechSec !== null;
            const verified = calculateVerifiedSpeakingRate({
              wordCount,
              durationSec: dur,
              activeSpeechDurationSec: activeSpeechSec ?? undefined,
              storedWpm: m?.speech_rate ? Number(m.speech_rate) : ai?.speechRate?.wpm,
            });
            const fluency = calculateFluencyScore({
              hasAnalysisCompleted: sess.analysis_status === 'completed' || m !== undefined,
              isInsufficientEvidence: ai?.processingStatus === 'insufficient_evidence',
              hasMetrics: m !== undefined || ai !== null,
              durationSec: dur,
              wordCount: verified.reliableWordCount ?? 0,
              activeSpeechDurationSec: activeSpeechSec ?? undefined,
              repCount: patterns.repCount,
              prolCount: patterns.prolCount,
              blockCount: patterns.blockCount,
              wpm: verified.wpm ?? 0,
              exerciseId: sess.exercise_id,
            });

            return {
              sessionId: sess.id,
              patientName: sess.profiles?.full_name || 'Patient',
              exerciseTitle: sess.exercises?.name || (sess.exercise_id ? getExerciseDetailsById(sess.exercise_id)?.title || 'Exercise Routine' : 'Practice Session'),
              duration: dur,
              isDirectAudio,
              activeSpeechSec: typeof activeSpeechSec === 'number' ? activeSpeechSec : null,
              pauseCount,
              wpm: verified.wpm,
              fluencyPercentage: fluency.available ? fluency.percentage : null,
              fluencyStatus: fluency.status,
              repCount: patterns.repCount,
              prolCount: patterns.prolCount,
              blockCount: patterns.blockCount,
              suggestedExercise: sess.recommended_exercise || ai?.recommendedExercise || null,
              slpDecision: ai?.slpReview?.decision || 'pending',
              reviewStatus: sess.review_status,
            };
          });
          setSpeechMetrics(formattedMetrics);
        } else {
          setSessionCount(0);
          setTotalPracticeSeconds(0);
          setNeedsReviewSessions([]);
          setRecentSessions([]);
          setInactivePatients([]);
          setSpeechMetrics([]);
        }

      } catch (err) {
        console.error("Dashboard error:", err);
      } finally {
        setLoading(false);
      }
    }

    loadDashboard();

    // Setup realtime subscription for live synchronization
    const channel = supabase
      .channel(`slp_dashboard_changes_${profile?.id || 'anon'}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sessions' }, () => {
        loadDashboard();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'patient_assignments' }, () => {
        loadDashboard();
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [profile?.id]);

  if (loading) {
    return (
      <div className="space-y-8 max-w-5xl">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">SLP Dashboard</h1>
          <p className="text-slate-500 text-sm">Overview of your assigned patients and practice sessions.</p>
        </div>
        <div className="grid gap-6 sm:grid-cols-2 md:grid-cols-4">
          <CardSkeleton />
          <CardSkeleton />
          <CardSkeleton />
          <CardSkeleton />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-8 max-w-5xl">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">SLP Dashboard</h1>
          <p className="text-slate-500 text-sm">Overview of your assigned patients and sessions.</p>
        </div>
        <div className="flex items-center gap-2">
          <Link 
            to="/slp/find-patients" 
            className="flex items-center gap-1.5 text-xs px-3.5 py-2 bg-teal-600 hover:bg-teal-700 text-white rounded-md font-medium shadow-sm transition-colors"
          >
            <UserPlus className="w-3.5 h-3.5" />
            Find Patients
          </Link>
          <Link 
            to="/slp/requests" 
            className="relative flex items-center gap-1.5 text-xs px-3.5 py-2 border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 rounded-md font-medium shadow-sm transition-colors"
          >
            <Inbox className="w-3.5 h-3.5 text-teal-600" />
            Requests
            {pendingRequestsCount > 0 && (
              <span className="ml-1 px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-amber-500 text-white">
                {pendingRequestsCount}
              </span>
            )}
          </Link>
          <Link 
            to="/slp/assistant" 
            className="flex items-center gap-1.5 text-xs px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-md font-medium shadow-sm transition-colors"
          >
            <Sparkles className="w-3.5 h-3.5 text-indigo-200" />
            Clinical Assistant
          </Link>
        </div>
      </div>

      {pendingIncomingRequestCount > 0 && (
        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-amber-100 text-amber-700 shrink-0">
              <Video className="w-4 h-4" />
            </div>
            <div>
              <p className="text-sm font-bold text-amber-950">
                {pendingIncomingRequestCount} Pending Live Session{" "}
                {pendingIncomingRequestCount === 1 ? "Request" : "Requests"}
              </p>
              <p className="text-xs text-amber-800">
                A patient has requested a live session. Review and accept or decline in Live Sessions.
              </p>
            </div>
          </div>
          <Link
            to="/slp/sessions?tab=live_sessions&subtab=requests"
            className="inline-flex items-center justify-center gap-1.5 text-xs px-3.5 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-lg font-semibold shadow-2xs transition-colors shrink-0"
          >
            Review Pending Requests
            <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      )}

      <div className="grid gap-6 sm:grid-cols-2 md:grid-cols-4">
        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 bg-teal-50 text-teal-600 rounded-lg">
                <Users className="w-6 h-6" />
              </div>
              <div>
                <p className="text-sm font-medium text-slate-500">Patients</p>
                <p className="text-2xl font-bold text-slate-900">{patientCount}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 bg-indigo-50 text-indigo-600 rounded-lg">
                <FileText className="w-6 h-6" />
              </div>
              <div>
                <p className="text-sm font-medium text-slate-500">Total Sessions</p>
                <p className="text-2xl font-bold text-slate-900">{sessionCount}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 bg-purple-50 text-purple-600 rounded-lg">
                <Clock className="w-6 h-6" />
              </div>
              <div>
                <p className="text-sm font-medium text-slate-500">Practice Time</p>
                <p className="text-2xl font-bold text-slate-900">{formatDuration(totalPracticeSeconds)}</p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="bg-white border-slate-200 shadow-sm">
          <CardContent className="pt-6">
            <div className="flex items-center gap-4">
              <div className="p-3 bg-amber-50 text-amber-600 rounded-lg">
                <Activity className="w-6 h-6" />
              </div>
              <div>
                <p className="text-sm font-medium text-slate-500">To Review</p>
                <p className="text-2xl font-bold text-slate-900">{needsReviewSessions.length}</p>
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <Card className="border-slate-200 shadow-sm overflow-hidden flex flex-col h-[380px] sm:h-[400px]">
          <CardHeader className="shrink-0 border-b border-slate-100 py-4 px-6 bg-slate-50/50">
            <CardTitle className="text-lg">Needs Review</CardTitle>
            <CardDescription>Sessions awaiting your clinical observation.</CardDescription>
          </CardHeader>
          <CardContent className="p-0 flex-1 overflow-y-auto min-h-0 divide-y divide-slate-100 overscroll-contain">
            {needsReviewSessions.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-8 text-center text-sm text-slate-500 italic">
                All caught up! No sessions pending review.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {needsReviewSessions.map((session) => {
                  const exerciseTitle = session.exercises?.name || (session.exercise_id ? getExerciseDetailsById(session.exercise_id)?.title || 'Exercise Routine' : 'Practice Session');
                  return (
                  <Link 
                    key={session.id}
                    to={`/slp/sessions?sessionId=${session.id}`}
                    className="flex items-center justify-between p-4 hover:bg-slate-50 transition-colors"
                  >
                    <div className="flex items-center gap-3">
                      <Avatar 
                        name={session.profiles?.full_name || 'Patient'} 
                        src={session.profiles?.avatar_url}
                        className="w-10 h-10 text-xs shrink-0"
                      />
                      <div className="space-y-0.5">
                        <div className="font-semibold text-slate-900 text-sm">
                          {session.profiles?.full_name || 'Patient'}
                        </div>
                        <div className="text-xs font-medium text-indigo-700">
                          {exerciseTitle}
                        </div>
                        <div className="flex items-center gap-2 text-xs text-slate-500">
                          <span>{new Date(session.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                          <span>•</span>
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            {formatDuration(session.duration)}
                          </span>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <Badge className="bg-amber-100 text-amber-800 hover:bg-amber-100 font-normal text-xs">Needs Review</Badge>
                      <ChevronRight className="w-4 h-4 text-slate-400" />
                    </div>
                  </Link>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-slate-200 shadow-sm overflow-hidden flex flex-col h-[380px] sm:h-[400px]">
          <CardHeader className="shrink-0 border-b border-slate-100 py-4 px-6 bg-slate-50/50">
            <CardTitle className="text-lg">Recent Sessions</CardTitle>
            <CardDescription>Latest patient activity.</CardDescription>
          </CardHeader>
          <CardContent className="p-0 flex-1 overflow-y-auto min-h-0 divide-y divide-slate-100 overscroll-contain">
            {recentSessions.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-8 text-center text-sm text-slate-500 italic">
                No recent sessions found.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {recentSessions.map((session) => {
                  const exerciseTitle = session.exercises?.name || (session.exercise_id ? getExerciseDetailsById(session.exercise_id)?.title || 'Exercise Routine' : 'Practice Session');
                  return (
                  <Link 
                    key={session.id}
                    to={`/slp/sessions?sessionId=${session.id}`}
                    className="flex items-center justify-between p-4 hover:bg-slate-50 transition-colors"
                  >
                    <div className="flex items-center gap-3">
                      <Avatar 
                        name={session.profiles?.full_name || 'Patient'} 
                        src={session.profiles?.avatar_url}
                        className="w-10 h-10 text-xs shrink-0"
                      />
                      <div className="space-y-0.5">
                        <div className="font-semibold text-slate-900 text-sm">
                          {session.profiles?.full_name || 'Patient'}
                        </div>
                        <div className="text-xs font-medium text-slate-600">
                          {exerciseTitle}
                        </div>
                        <div className="flex items-center gap-2 text-xs text-slate-500">
                          <span>{new Date(session.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                          <span>•</span>
                          <span className="flex items-center gap-1 font-mono">
                            <Clock className="w-3 h-3 text-slate-400" />
                            {formatDuration(session.duration)}
                          </span>
                        </div>
                      </div>
                    </div>
                    <ChevronRight className="w-4 h-4 text-slate-400 shrink-0" />
                  </Link>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-slate-200 shadow-sm overflow-hidden flex flex-col h-[380px] sm:h-[400px]">
          <CardHeader className="shrink-0 border-b border-slate-100 py-4 px-6 bg-slate-50/50">
            <CardTitle className="text-lg">Inactive Patients</CardTitle>
            <CardDescription>Patients with no sessions in 7 days.</CardDescription>
          </CardHeader>
          <CardContent className="p-0 flex-1 overflow-y-auto min-h-0 divide-y divide-slate-100 overscroll-contain">
            {inactivePatients.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-8 text-center text-sm text-slate-500 italic">
                All patients are active.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {inactivePatients.map((patient) => (
                  <Link 
                    key={patient.patient_id}
                    to={`/slp/patients/${patient.patient_id}`}
                    className="flex items-center justify-between p-4 hover:bg-slate-50 transition-colors"
                  >
                    <div className="font-medium text-slate-900">
                      {patient.profiles?.full_name || 'Patient'}
                    </div>
                    <Badge className="bg-slate-100 text-slate-600 hover:bg-slate-200 font-normal">Inactive</Badge>
                  </Link>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        <Card className="border-slate-200 shadow-sm overflow-hidden flex flex-col h-[380px] sm:h-[400px]">
          <CardHeader className="shrink-0 border-b border-slate-100 py-4 px-6 bg-slate-50/50 flex flex-row items-center justify-between">
            <div>
              <CardTitle className="text-lg">Recent Speech Observations</CardTitle>
              <CardDescription>Acoustic timing, pattern indicators & review status.</CardDescription>
            </div>
            <Link
              to="/slp/sessions"
              className="text-xs text-indigo-600 hover:text-indigo-800 font-medium inline-flex items-center gap-1"
            >
              All Sessions <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </CardHeader>
          <CardContent className="p-0 flex-1 overflow-y-auto min-h-0 divide-y divide-slate-100 overscroll-contain">
            {speechMetrics.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center p-8 text-center text-sm text-slate-500 italic">
                No recent practice sessions found.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {speechMetrics.map((item) => (
                  <Link
                    key={item.sessionId}
                    to={`/slp/sessions?sessionId=${item.sessionId}`}
                    className="block p-4 hover:bg-slate-50/80 transition-colors space-y-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-semibold text-slate-900 text-sm block truncate">
                          {item.patientName}
                        </span>
                        <span className="text-xs text-slate-500 block truncate">
                          {item.exerciseTitle} • {formatDuration(item.duration)}
                        </span>
                      </div>
                      <div className="text-right shrink-0">
                        {item.fluencyPercentage !== null ? (
                          <div className="flex items-baseline gap-1.5 justify-end">
                            <span className="text-xs text-slate-500 font-medium">{item.fluencyStatus}</span>
                            <span className="text-base font-bold text-indigo-600 tabular-nums">
                              {item.fluencyPercentage}%
                            </span>
                          </div>
                        ) : item.isDirectAudio ? (
                          <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-100">
                            Direct Audio
                          </span>
                        ) : (
                          <span className="text-xs text-slate-400">Score unavailable</span>
                        )}
                      </div>
                    </div>

                    {item.fluencyPercentage !== null && (
                      <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                        <div
                          className="bg-indigo-600 h-1.5 rounded-full transition-all duration-300"
                          style={{ width: `${item.fluencyPercentage}%` }}
                        />
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 pt-0.5">
                      {item.wpm ? (
                        <span>Rate: <strong className="text-slate-700">{item.wpm} WPM</strong></span>
                      ) : (
                        <span>
                          Active: <strong className="text-slate-700">{item.activeSpeechSec !== null ? `${item.activeSpeechSec.toFixed(1)}s` : "—"}</strong>
                          {" • "}
                          Pauses: <strong className="text-slate-700">{item.pauseCount}</strong>
                        </span>
                      )}
                      <span className="flex items-center gap-2">
                        <span>Rep: <strong className="text-slate-700">{item.repCount}</strong></span>
                        <span>•</span>
                        <span>Prol: <strong className="text-slate-700">{item.prolCount}</strong></span>
                        <span>•</span>
                        <span>Blocks: <strong className="text-slate-700">{item.blockCount}</strong></span>
                      </span>
                    </div>

                    {item.suggestedExercise && (
                      <div className="flex items-center justify-between gap-2 text-[11px] pt-1 border-t border-slate-100/80 text-slate-600">
                        <span className="truncate">
                          AI Suggestion: <strong className="text-slate-800">{item.suggestedExercise}</strong>
                        </span>
                        <span className="text-[10px] font-medium text-teal-700 shrink-0">
                          {item.slpDecision && item.slpDecision !== 'pending' ? `SLP ${item.slpDecision}` : 'Pending SLP'}
                        </span>
                      </div>
                    )}
                  </Link>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
