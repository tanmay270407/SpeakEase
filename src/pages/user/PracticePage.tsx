import React, { useState, useRef, useEffect } from "react";
import { useNavigate, Link } from "react-router-dom";
import {
  Mic,
  Square,
  Shield,
  AlertCircle,
  Loader2,
  RefreshCw,
  Heart,
  UserCheck,
  Clock,
  Target,
  Play,
  Pause,
  RotateCcw,
  CheckCircle2,
  UploadCloud,
  Volume2,
  XCircle,
  BookOpen,
  Lock,
} from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Card, CardContent } from "../../components/ui/Card";
import { supabase } from "../../lib/supabase";
import { useAuth } from "../../contexts/AuthContext";
import { formatDuration } from "../../lib/utils";
import { getAuthoritativeAudioDuration } from "../../lib/audioDuration";
import { PracticeContentItem, getRandomPracticeParagraph } from "../../lib/practiceContent";
import { connectionService } from "../../services/connectionService";

const SUPPORTED_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/wav",
];

function getSupportedAudioMimeType(): { mimeType: string; extension: string } | null {
  if (typeof window === "undefined" || typeof window.MediaRecorder === "undefined") {
    return null;
  }
  for (const candidate of SUPPORTED_MIME_CANDIDATES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) {
        const clean = candidate.split(";")[0].trim();
        const extension = clean.includes("mp4")
          ? "mp4"
          : clean.includes("ogg")
          ? "ogg"
          : clean.includes("wav")
          ? "wav"
          : "webm";
        return { mimeType: candidate, extension };
      }
    } catch (_) {
      // Continue checking candidates
    }
  }
  // Default fallback if browser MediaRecorder doesn't report specific type support
  return { mimeType: "", extension: "webm" };
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

type PracticeStep =
  | "consent"
  | "ready"
  | "recording"
  | "review"
  | "uploading"
  | "analyzing"
  | "completed"
  | "upload_error"
  | "processing_error";

type RecordingState =
  | "idle"
  | "requesting"
  | "recording"
  | "paused"
  | "stopped"
  | "error"
  | "denied"
  | "unsupported";

export function PracticePage() {
  const { profile } = useAuth();
  const navigate = useNavigate();

  // Active connected SLP info
  const [activeSLP, setActiveSLP] = useState<{ full_name: string; professional_title: string | null } | null>(null);

  // Workflow step state
  const [step, setStep] = useState<PracticeStep>("consent");
  const [consentId, setConsentId] = useState<string | null>(null);
  const [isSubmittingConsent, setIsSubmittingConsent] = useState(false);

  // Dynamic practice reading paragraph state
  const [practiceContent, setPracticeContent] = useState<PracticeContentItem>(getRandomPracticeParagraph());
  const [isLoadingContent, setIsLoadingContent] = useState(false);

  // Recording Engine state
  const [recordingState, setRecordingState] = useState<RecordingState>("idle");
  const [micPermissionStatus, setMicPermissionStatus] = useState<"prompt" | "granted" | "denied" | "unknown">("unknown");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [interruptionNotice, setInterruptionNotice] = useState<string | null>(null);

  // Timing & Audio Blob state
  const [duration, setDuration] = useState(0);
  const accumulatedMsRef = useRef<number>(0);
  const activeSegmentStartRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const audioBlobRef = useRef<Blob | null>(null);
  const isCancelledRef = useRef<boolean>(false);

  const [recordedMimeType, setRecordedMimeType] = useState<string>("audio/webm");
  const [recordedExtension, setRecordedExtension] = useState<string>("webm");
  const [recordedFileSize, setRecordedFileSize] = useState<number>(0);

  // Pre-submission Review Audio Player state
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isPreviewPlaying, setIsPreviewPlaying] = useState(false);
  const [previewProgress, setPreviewProgress] = useState(0);
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);

  // Web Audio API live waveform & level visualizer
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const [audioLevel, setAudioLevel] = useState(0);
  const [waveformBars, setWaveformBars] = useState<number[]>(new Array(24).fill(12));

  const [sessionId, setSessionId] = useState<string | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const audioUploadedRef = useRef<boolean>(false);

  // Check browser microphone permission state if Permissions API is available
  const checkMicrophonePermission = async () => {
    if (typeof window === "undefined" || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setRecordingState("unsupported");
      setErrorMsg("Your browser does not support audio recording. Please use a modern browser such as Chrome, Edge, Firefox, or Safari.");
      return;
    }
    if (!getSupportedAudioMimeType()) {
      setRecordingState("unsupported");
      setErrorMsg("MediaRecorder API is not supported in this browser environment.");
      return;
    }
    try {
      if (navigator.permissions && navigator.permissions.query) {
        const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
        setMicPermissionStatus(status.state as "prompt" | "granted" | "denied");
        status.onchange = () => {
          setMicPermissionStatus(status.state as "prompt" | "granted" | "denied");
          if (status.state === "granted" && recordingState === "denied") {
            setRecordingState("idle");
            setErrorMsg(null);
          }
        };
      }
    } catch (_) {
      // Some browsers do not support querying 'microphone' via Permissions API
    }
  };

  // Load patient's connected SLP and check if consent was already given in this browser session
  useEffect(() => {
    checkMicrophonePermission();

    const hasConsentedBefore = sessionStorage.getItem("speakease_practice_consent") === "true";
    const savedConsentId = sessionStorage.getItem("speakease_practice_consent_id");
    if (hasConsentedBefore) {
      if (savedConsentId) setConsentId(savedConsentId);
      setStep("ready");
      loadDynamicPracticeContent();
    }

    async function loadSLP() {
      if (profile?.id) {
        try {
          const res = await connectionService.getPatientActiveSLP(profile.id);
          if (res?.slps) {
            setActiveSLP({
              full_name: res.slps.full_name,
              professional_title: res.slps.professional_title || null,
            });
          }
        } catch (err) {
          console.warn("Could not fetch connected SLP:", err);
        }
      }
    }
    loadSLP();
  }, [profile?.id]);

  // Fetch or generate dynamic practice content
  const loadDynamicPracticeContent = async () => {
    setIsLoadingContent(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.access_token) {
        const res = await fetch("/api/practice/content", {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        if (res.ok) {
          const json = await res.json();
          if (json.content?.paragraph) {
            setPracticeContent(json.content);
            return;
          }
        }
      }
      setPracticeContent(getRandomPracticeParagraph(practiceContent.id));
    } catch (err) {
      console.warn("Falling back to local dynamic practice paragraph:", err);
      setPracticeContent(getRandomPracticeParagraph(practiceContent.id));
    } finally {
      setIsLoadingContent(false);
    }
  };

  // Explicit Patient Consent Handler
  const handleAgree = async () => {
    if (!profile?.id) return;
    setIsSubmittingConsent(true);
    setErrorMsg(null);
    try {
      const { data, error } = await (supabase.from("consents") as any)
        .insert({
          user_id: profile.id,
          consent_type: "AUDIO_RECORDING_ANALYSIS",
        })
        .select()
        .single();

      if (error) throw error;

      const newConsentId = data?.id || null;
      setConsentId(newConsentId);
      sessionStorage.setItem("speakease_practice_consent", "true");
      if (newConsentId) {
        sessionStorage.setItem("speakease_practice_consent_id", newConsentId);
      }

      await loadDynamicPracticeContent();
      setStep("ready");
      setRecordingState("idle");
    } catch (err: any) {
      console.error("Consent recording error:", err);
      setErrorMsg("Failed to save your consent preference. Please check your connection and try again.");
    } finally {
      setIsSubmittingConsent(false);
    }
  };

  const cleanupPreviewUrl = () => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    setIsPreviewPlaying(false);
    setPreviewProgress(0);
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      setPreviewUrl(null);
    }
  };

  const cleanupAudioContext = () => {
    if (animFrameRef.current) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (audioContextRef.current && audioContextRef.current.state !== "closed") {
      audioContextRef.current.close().catch(() => {});
      audioContextRef.current = null;
    }
    analyserRef.current = null;
    setAudioLevel(0);
    setWaveformBars(new Array(24).fill(12));
  };

  const stopMediaTracks = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        track.onended = null;
        track.stop();
      });
      streamRef.current = null;
    }
  };

  const handleCancel = () => {
    isCancelledRef.current = true;
    cleanupAudioContext();
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch (_) {}
    }
    stopMediaTracks();
    cleanupPreviewUrl();
    audioChunksRef.current = [];
    audioBlobRef.current = null;
    sessionIdRef.current = null;
    audioUploadedRef.current = false;
    setSessionId(null);
    navigate("/dashboard");
  };

  const startTimerLoop = () => {
    if (timerRef.current) clearInterval(timerRef.current);
    timerRef.current = window.setInterval(() => {
      const activeElapsed = activeSegmentStartRef.current
        ? Date.now() - activeSegmentStartRef.current
        : 0;
      const totalElapsedSec = Math.floor((accumulatedMsRef.current + activeElapsed) / 1000);
      setDuration(totalElapsedSec);
    }, 200);
  };

  const setupLiveVisualizer = (stream: MediaStream) => {
    try {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
      if (!AudioCtx) return;
      const audioCtx = new AudioCtx();
      audioContextRef.current = audioCtx;
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 64;
      analyser.smoothingTimeConstant = 0.75;
      analyserRef.current = analyser;
      source.connect(analyser);

      const dataArray = new Uint8Array(analyser.frequencyBinCount);
      const updateVisualizer = () => {
        if (!analyserRef.current) return;
        analyserRef.current.getByteFrequencyData(dataArray);
        let sum = 0;
        const nextBars: number[] = [];
        for (let i = 0; i < 24; i++) {
          const val = dataArray[i % dataArray.length] || 0;
          sum += val;
          const normalized = Math.max(12, Math.min(100, Math.round((val / 255) * 100)));
          nextBars.push(normalized);
        }
        const avg = sum / 24;
        setAudioLevel(Math.min(100, Math.round((avg / 140) * 100)));
        setWaveformBars(nextBars);
        animFrameRef.current = requestAnimationFrame(updateVisualizer);
      };
      updateVisualizer();
    } catch (e) {
      console.warn("Live visualizer Web Audio API setup notice:", e);
    }
  };

  const startRecording = async () => {
    setErrorMsg(null);
    setInterruptionNotice(null);
    cleanupPreviewUrl();
    isCancelledRef.current = false;

    const formatSupport = getSupportedAudioMimeType();
    if (!formatSupport || !navigator.mediaDevices?.getUserMedia) {
      setRecordingState("unsupported");
      setErrorMsg("Audio recording is not supported by your current browser or device.");
      return;
    }

    setRecordingState("requesting");
    audioChunksRef.current = [];
    audioBlobRef.current = null;
    sessionIdRef.current = null;
    audioUploadedRef.current = false;
    setSessionId(null);
    accumulatedMsRef.current = 0;
    activeSegmentStartRef.current = null;
    setDuration(0);

    try {
      let stream: MediaStream;
      try {
        // Request speech-preserving constraints so soft prolongations and blocks are not erased by aggressive DSP
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1,
          },
        });
      } catch (_) {
        // Fallback to standard audio constraint if device rejects specific constraints
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      }

      streamRef.current = stream;
      setMicPermissionStatus("granted");

      // Detect hardware microphone disconnection / OS interruption mid-recording
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.onended = () => {
          if (
            mediaRecorderRef.current &&
            mediaRecorderRef.current.state !== "inactive" &&
            !isCancelledRef.current
          ) {
            setInterruptionNotice(
              "Your microphone disconnected during recording. Any audio captured before the interruption has been preserved below for review."
            );
            stopRecording();
          }
        };
      }

      setupLiveVisualizer(stream);

      const recorderOptions = formatSupport.mimeType ? { mimeType: formatSupport.mimeType } : undefined;
      const mediaRecorder = new MediaRecorder(stream, recorderOptions);
      mediaRecorderRef.current = mediaRecorder;

      const actualMime = mediaRecorder.mimeType || formatSupport.mimeType || "audio/webm";
      const cleanMime = actualMime.split(";")[0].trim() || "audio/webm";
      const ext = cleanMime.includes("mp4")
        ? "mp4"
        : cleanMime.includes("ogg")
        ? "ogg"
        : cleanMime.includes("wav")
        ? "wav"
        : "webm";
      setRecordedMimeType(actualMime);
      setRecordedExtension(ext);

      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          audioChunksRef.current.push(e.data);
        }
      };

      mediaRecorder.onerror = (event: any) => {
        console.error("MediaRecorder error:", event);
        setInterruptionNotice("A recording interruption occurred on your device.");
        stopRecording();
      };

      mediaRecorder.onstart = () => {
        activeSegmentStartRef.current = Date.now();
        setRecordingState("recording");
        setStep("recording");
        startTimerLoop();
      };

      mediaRecorder.onpause = () => {
        if (activeSegmentStartRef.current) {
          accumulatedMsRef.current += Date.now() - activeSegmentStartRef.current;
          activeSegmentStartRef.current = null;
        }
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        setAudioLevel(0);
        setWaveformBars(new Array(24).fill(12));
        setRecordingState("paused");
      };

      mediaRecorder.onresume = () => {
        activeSegmentStartRef.current = Date.now();
        setRecordingState("recording");
        startTimerLoop();
      };

      mediaRecorder.onstop = () => {
        if (activeSegmentStartRef.current) {
          accumulatedMsRef.current += Date.now() - activeSegmentStartRef.current;
          activeSegmentStartRef.current = null;
        }
        cleanupAudioContext();
        if (timerRef.current) {
          clearInterval(timerRef.current);
          timerRef.current = null;
        }
        stopMediaTracks();
        if (!isCancelledRef.current) {
          finalizeRecordingForReview(actualMime);
        }
      };

      mediaRecorder.start(100);
    } catch (err: any) {
      console.error("Microphone access error:", err);
      cleanupAudioContext();
      stopMediaTracks();
      if (
        err.name === "NotAllowedError" ||
        err.name === "PermissionDeniedError" ||
        err.message?.toLowerCase().includes("permission")
      ) {
        setMicPermissionStatus("denied");
        setRecordingState("denied");
      } else if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
        setRecordingState("error");
        setErrorMsg("No microphone was detected on your device. Please connect a microphone and try again.");
      } else {
        setRecordingState("error");
        setErrorMsg(err.message || "Could not access your microphone. Please check your device settings.");
      }
    }
  };

  const pauseRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === "recording") {
      try {
        mediaRecorderRef.current.pause();
      } catch (err) {
        console.warn("Pause not supported on this recorder instance:", err);
      }
    }
  };

  const resumeRecording = () => {
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === "paused") {
      try {
        mediaRecorderRef.current.resume();
      } catch (err) {
        console.warn("Resume failed:", err);
      }
    }
  };

  const stopRecording = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch (err) {
        console.warn("Error stopping mediaRecorder:", err);
      }
      setRecordingState("stopped");
    }
  };

  const cancelActiveRecording = () => {
    isCancelledRef.current = true;
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    cleanupAudioContext();
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch (_) {}
    }
    stopMediaTracks();
    cleanupPreviewUrl();
    audioChunksRef.current = [];
    audioBlobRef.current = null;
    sessionIdRef.current = null;
    audioUploadedRef.current = false;
    setSessionId(null);
    accumulatedMsRef.current = 0;
    activeSegmentStartRef.current = null;
    setDuration(0);
    setErrorMsg(null);
    setInterruptionNotice(null);
    setRecordingState("idle");
    setStep("ready");
  };

  const finalizeRecordingForReview = async (mimeTypeUsed: string) => {
    const effectiveMime = (mimeTypeUsed || "audio/webm").split(";")[0].trim();
    const audioBlob = new Blob(audioChunksRef.current, { type: effectiveMime });

    // Validate non-empty recording
    if (!audioBlob || audioBlob.size < 256) {
      setRecordingState("error");
      setStep("ready");
      setErrorMsg(
        "The recording was empty or too brief to capture audio. Please check your microphone and record your practice passage again."
      );
      return;
    }

    audioBlobRef.current = audioBlob;
    setRecordedFileSize(audioBlob.size);

    let authoritativeDuration = await getAuthoritativeAudioDuration(audioBlob);
    const wallClockSec = Math.max(1, Math.round(accumulatedMsRef.current / 1000));
    if (authoritativeDuration <= 0) {
      authoritativeDuration = wallClockSec;
    }

    setDuration(authoritativeDuration);

    const objectUrl = URL.createObjectURL(audioBlob);
    setPreviewUrl(objectUrl);
    setPreviewProgress(0);
    setIsPreviewPlaying(false);
    setRecordingState("stopped");
    setStep("review");
  };

  const handleRetakeRecording = () => {
    cleanupPreviewUrl();
    audioChunksRef.current = [];
    audioBlobRef.current = null;
    accumulatedMsRef.current = 0;
    activeSegmentStartRef.current = null;
    setDuration(0);
    setRecordedFileSize(0);
    setErrorMsg(null);
    setInterruptionNotice(null);
    sessionIdRef.current = null;
    audioUploadedRef.current = false;
    setSessionId(null);
    setRecordingState("idle");
    setStep("ready");
  };

  const togglePreviewPlayback = () => {
    if (!previewAudioRef.current || !previewUrl) return;
    if (isPreviewPlaying) {
      previewAudioRef.current.pause();
      setIsPreviewPlaying(false);
    } else {
      previewAudioRef.current
        .play()
        .then(() => setIsPreviewPlaying(true))
        .catch((err) => {
          console.warn("Preview playback failed:", err);
          setErrorMsg("Could not play back preview audio in this browser.");
        });
    }
  };

  const handlePreviewSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (!previewAudioRef.current) return;
    const nextTime = Number(e.target.value);
    previewAudioRef.current.currentTime = nextTime;
    setPreviewProgress(nextTime);
  };

  // Submit confirmed recording: Upload -> Save Metadata -> Run Real Speech Analysis
  const handleSubmitRecording = async () => {
    // If recording was already uploaded in a previous attempt, retry analysis directly without re-uploading
    if (sessionIdRef.current && audioUploadedRef.current) {
      await handleRetryAnalysisOnly();
      return;
    }

    const audioBlob = audioBlobRef.current;
    if (!audioBlob || audioBlob.size === 0) {
      setErrorMsg("No valid audio recording found to upload. Please retake your recording.");
      setStep("ready");
      setRecordingState("idle");
      return;
    }

    if (!profile?.id) {
      setErrorMsg("Your session has expired. Please sign in again.");
      return;
    }

    // Stop preview player if playing
    if (previewAudioRef.current && isPreviewPlaying) {
      previewAudioRef.current.pause();
      setIsPreviewPlaying(false);
    }

    setErrorMsg(null);
    setStep("uploading");

    let activeSessionId = sessionIdRef.current || sessionId;

    try {
      const { data: { session: authSession } } = await supabase.auth.getSession();
      if (!authSession?.access_token) {
        throw new Error("Authentication token missing. Please refresh and sign in again.");
      }

      // 1. Ensure a consent row exists for this specific session (even on repeat practice in same tab)
      let activeConsentId = consentId;
      if (!activeConsentId) {
        try {
          const { data: cData } = await (supabase.from("consents") as any)
            .insert({
              user_id: profile.id,
              consent_type: "AUDIO_RECORDING_ANALYSIS",
            })
            .select()
            .single();
          if (cData?.id) {
            activeConsentId = cData.id;
            setConsentId(cData.id);
          }
        } catch (cErr) {
          console.warn("Consent record creation notice:", cErr);
        }
      }

      // 2. Create the practice session row if not already created during a previous upload attempt
      if (!activeSessionId) {
        const { data: sessionData, error: sessionError } = await (supabase.from("sessions") as any)
          .insert({
            user_id: profile.id,
            exercise_id: null,
            duration: Math.max(1, duration),
            review_status: "NOT_REVIEWED",
            analysis_status: "analyzing",
          })
          .select()
          .single();

        if (sessionError || !sessionData?.id) {
          throw new Error(sessionError?.message || "Failed to initialize practice session record.");
        }

        activeSessionId = sessionData.id;
        sessionIdRef.current = activeSessionId;
        setSessionId(activeSessionId);

        if (activeConsentId) {
          await (supabase.from("consents") as any)
            .update({ session_id: activeSessionId })
            .eq("id", activeConsentId);
        }
      }

      // 3. Upload recording directly to Supabase Storage bucket `session_audio`
      const cleanMime = (recordedMimeType || "audio/webm").split(";")[0].trim();
      const storagePath = `${profile.id}/${activeSessionId}.${recordedExtension}`;
      try {
        const { error: storageUploadError } = await supabase.storage
          .from("session_audio")
          .upload(storagePath, audioBlob, {
            contentType: cleanMime,
            upsert: true,
          });
        if (!storageUploadError) {
          audioUploadedRef.current = true;
        }
      } catch (storageErr) {
        console.warn("Direct Supabase storage upload notice (backend will also persist):", storageErr);
      }

      // 4. Upload recording and passage metadata to backend `/api/analyze-speech`
      setStep("analyzing");

      const formData = new FormData();
      formData.append("sessionId", activeSessionId!);
      formData.append("duration", String(Math.max(1, duration)));
      formData.append("mimeType", recordedMimeType || "audio/webm");
      formData.append("targetPassageText", practiceContent.paragraph || "");
      formData.append(
        "passageTitle",
        `${practiceContent.category || "Practice Passage"}${
          practiceContent.targetFocus ? ` — ${practiceContent.targetFocus}` : ""
        }`
      );
      formData.append("audio", audioBlob, `recording.${recordedExtension}`);

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort("request_timeout"), 90000);

      let response: Response;
      try {
        response = await fetch("/api/analyze-speech", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authSession.access_token}`,
            Accept: "application/json",
          },
          body: formData,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const rawText = await response.text();
      let parsedJson: any = null;

      if (contentType.includes("application/json")) {
        try {
          parsedJson = rawText ? JSON.parse(rawText) : null;
        } catch (_jsonErr) {
          parsedJson = null;
        }
      }

      if (!response.ok) {
        const errMessage =
          parsedJson?.error ||
          parsedJson?.details ||
          (rawText.trim().startsWith("<")
            ? `The analysis server returned an unexpected HTML error page (HTTP ${response.status}). Your recording is saved—please retry analysis.`
            : `Failed to process practice recording (HTTP ${response.status}).`);

        if (
          !audioUploadedRef.current &&
          (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404)
        ) {
          setErrorMsg(errMessage);
          setStep("upload_error");
          return;
        }

        // Audio was saved in Step 3 or Stage 1 of backend pipeline; allow retrying analysis without re-recording
        audioUploadedRef.current = true;
        setErrorMsg(errMessage);
        setStep("processing_error");
        return;
      }

      audioUploadedRef.current = true;

      if (!contentType.includes("application/json") || !parsedJson) {
        setErrorMsg(
          "The speech analysis service returned a non-JSON response. Your recording is safely stored—please click Retry Analysis below."
        );
        setStep("processing_error");
        return;
      }

      if (!parsedJson.success) {
        setErrorMsg(
          parsedJson.error ||
            parsedJson.details ||
            "Analysis did not return a complete result. You can retry analysis below."
        );
        setStep("processing_error");
        return;
      }

      // 5. Success! Show brief confirmation and navigate to the verified session result page
      setStep("completed");
      cleanupPreviewUrl();
      setTimeout(() => {
        navigate(`/practice/${activeSessionId}`);
      }, 450);
    } catch (err: any) {
      console.warn("Recording upload/submission notice:", err);
      const isAbort =
        err === "request_timeout" ||
        err?.name === "AbortError" ||
        err?.name === "TimeoutError" ||
        (typeof err?.message === "string" && err.message.toLowerCase().includes("aborted"));
      const isHtmlSyntaxError =
        typeof err?.message === "string" &&
        (err.message.includes("Unexpected token '<'") || err.message.includes("is not valid JSON"));

      if (sessionIdRef.current) {
        try {
          const { data: checkSession } = await (supabase.from("sessions") as any)
            .select("analysis_status")
            .eq("id", sessionIdRef.current)
            .maybeSingle();
          if (checkSession?.analysis_status === "completed") {
            setStep("completed");
            cleanupPreviewUrl();
            navigate(`/practice/${sessionIdRef.current}`);
            return;
          }
        } catch (_) {}
      }

      if (isAbort || isHtmlSyntaxError || audioUploadedRef.current) {
        if (sessionIdRef.current) {
          audioUploadedRef.current = true;
        }
        setErrorMsg(
          isAbort
            ? "Speech analysis timed out. Your recording is safely saved—please click Retry Analysis."
            : err?.message || "Speech analysis is temporarily unavailable. Your recording is saved—please click Retry Analysis."
        );
        setStep(sessionIdRef.current ? "processing_error" : "upload_error");
        return;
      }

      setErrorMsg(
        err?.message ||
          "Network error while uploading your recording. Your audio is still preserved in memory—please retry uploading."
      );
      setStep("upload_error");
    }
  };

  // Retry analysis when audio is already saved on the server
  const handleRetryAnalysisOnly = async () => {
    const targetSessionId = sessionIdRef.current || sessionId;
    if (!targetSessionId) {
      await handleSubmitRecording();
      return;
    }
    setErrorMsg(null);
    setStep("analyzing");
    try {
      const { data: { session: authSession } } = await supabase.auth.getSession();
      if (!authSession?.access_token) throw new Error("Not authenticated");

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort("request_timeout"), 90000);

      let response: Response;
      try {
        response = await fetch(`/api/sessions/${targetSessionId}/retry-analysis`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${authSession.access_token}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeoutId);
      }

      const contentType = (response.headers.get("content-type") || "").toLowerCase();
      const rawText = await response.text();
      let parsedJson: any = null;

      if (contentType.includes("application/json")) {
        try {
          parsedJson = rawText ? JSON.parse(rawText) : null;
        } catch (_) {
          parsedJson = null;
        }
      }

      if (!response.ok) {
        throw new Error(
          parsedJson?.error ||
            parsedJson?.details ||
            `Speech analysis failed (HTTP ${response.status}). Please try again.`
        );
      }

      if (!contentType.includes("application/json") || !parsedJson || !parsedJson.success) {
        throw new Error(
          parsedJson?.error ||
            "The speech analysis service returned an incomplete or non-JSON response. Please try again."
        );
      }

      setStep("completed");
      cleanupPreviewUrl();
      setTimeout(() => {
        navigate(`/practice/${targetSessionId}`);
      }, 450);
    } catch (err: any) {
      console.warn("Retry analysis notice:", err);
      const isAbort =
        err === "request_timeout" ||
        err?.name === "AbortError" ||
        err?.name === "TimeoutError" ||
        (typeof err?.message === "string" && err.message.toLowerCase().includes("aborted"));

      try {
        const { data: checkSession } = await (supabase.from("sessions") as any)
          .select("analysis_status")
          .eq("id", targetSessionId)
          .maybeSingle();
        if (checkSession?.analysis_status === "completed") {
          setStep("completed");
          cleanupPreviewUrl();
          navigate(`/practice/${targetSessionId}`);
          return;
        }
      } catch (_) {}

      setErrorMsg(
        isAbort
          ? "Speech analysis timed out. Your recording is safely saved—please try again."
          : err?.message || "Speech analysis is temporarily unavailable."
      );
      setStep("processing_error");
    }
  };

  useEffect(() => {
    return () => {
      cleanupAudioContext();
      if (timerRef.current) clearInterval(timerRef.current);
      stopMediaTracks();
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, []);

  // Estimated practice duration calculation
  const wordCount = practiceContent.paragraph ? practiceContent.paragraph.split(/\s+/).length : 50;
  const estimatedMin = Math.max(1, Math.round(wordCount / 60));

  // Audio input level status label
  const inputLevelFeedback =
    recordingState === "paused"
      ? "Recording Paused"
      : audioLevel < 8
      ? "Waiting for voice input — speak clearly into your microphone"
      : audioLevel > 85
      ? "High input level — move slightly back from the microphone"
      : "Good microphone input level detected";

  return (
    <div className="max-w-3xl mx-auto py-8 px-4 space-y-6">
      {/* Clinician Visibility & Privacy Status Banner */}
      <div className="bg-indigo-50/70 border border-indigo-100 rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-3 text-xs text-indigo-900">
        <div className="flex items-center gap-2">
          <UserCheck className="w-4 h-4 text-indigo-600 shrink-0" aria-hidden="true" />
          <span>
            {activeSLP ? (
              <>
                Connected Clinician: <strong className="font-semibold text-indigo-950">{activeSLP.full_name}</strong>.
                Submitted recordings are privately shared with your assigned SLP for clinical review.
              </>
            ) : (
              <>
                Private practice mode. Recordings are stored strictly in your private account until you connect with an SLP.
              </>
            )}
          </span>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {step !== "consent" && (
            <button
              type="button"
              onClick={() => setStep("consent")}
              className="text-[11px] font-medium text-indigo-700 hover:text-indigo-950 underline cursor-pointer"
            >
              Privacy & Consent Details
            </button>
          )}
          <span className="text-[11px] font-semibold text-indigo-800">
            {activeSLP ? "Shared with Assigned SLP" : "Private Mode"}
          </span>
        </div>
      </div>

      {/* 1. SEPARATE CONSENT SCREEN - No recording or upload is permitted before explicit consent */}
      {step === "consent" && (
        <Card id="practice-consent-card" className="border-slate-200 shadow-sm max-w-xl mx-auto bg-white">
          <CardContent className="pt-8 pb-8 px-6 space-y-6">
            <div className="mx-auto bg-indigo-50 w-16 h-16 rounded-full flex items-center justify-center">
              <Shield className="w-8 h-8 text-indigo-600" aria-hidden="true" />
            </div>
            <div className="space-y-2 text-center">
              <h2 className="text-xl font-bold text-slate-900">Practice Privacy & Informed Consent</h2>
              <p className="text-slate-600 max-w-md mx-auto text-sm leading-relaxed">
                Before accessing the microphone or recording your speech, please review how your practice audio is handled:
              </p>
            </div>

            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3 text-xs text-slate-700 text-left">
              <div className="flex items-start gap-2.5">
                <Lock className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <span className="font-semibold text-slate-900">Private Storage & Review Before Upload: </span>
                  Your voice is recorded locally in your browser first. Nothing is uploaded until you listen to or review your recording and explicitly click Submit.
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <UserCheck className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <span className="font-semibold text-slate-900">Clinician Access: </span>
                  {activeSLP
                    ? `Only you and your assigned Speech-Language Pathologist (${activeSLP.full_name}) can access your submitted session audio and clinical metrics.`
                    : "Your recordings remain strictly private to your account. If you connect with an SLP in the future, your assigned clinician will be able to review your sessions."}
                </div>
              </div>
              <div className="flex items-start gap-2.5">
                <Clock className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" aria-hidden="true" />
                <div>
                  <span className="font-semibold text-slate-900">Retention & Cancellation: </span>
                  Submitted recordings are retained in your longitudinal practice history to track progress over time. You may cancel or retake a recording at any time prior to submission.
                </div>
              </div>
            </div>

            {errorMsg && (
              <div className="text-red-600 text-sm flex items-center justify-center gap-1.5 bg-red-50 p-3 rounded-lg border border-red-200">
                <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{errorMsg}</span>
              </div>
            )}

            <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
              <Button
                variant="outline"
                onClick={handleCancel}
                className="w-full sm:w-auto min-h-[44px] px-6 text-sm font-medium"
                id="practice-consent-cancel-btn"
              >
                Cancel
              </Button>
              <Button
                onClick={handleAgree}
                disabled={isSubmittingConsent}
                className="w-full sm:w-auto bg-indigo-600 hover:bg-indigo-700 text-white font-semibold min-h-[44px] px-6 text-sm shadow-sm"
                id="practice-consent-agree-btn"
              >
                {isSubmittingConsent ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin mr-2" aria-hidden="true" />
                    Saving Consent...
                  </>
                ) : (
                  "I Consent & Continue"
                )}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 2. PRACTICE RECORDING & REVIEW INTERFACE */}
      {(step === "ready" || step === "recording" || step === "review") && (
        <div id="practice-recording-container" className="space-y-6 animate-in fade-in duration-200">
          {/* Page Header */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-200 pb-4">
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">Speech Practice Session</h1>
              <p className="text-slate-600 text-sm">
                Read the passage aloud at a relaxed, steady pace and review your recording before submitting.
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={handleCancel}
              className="self-start sm:self-auto text-xs text-slate-600 hover:text-slate-900 min-h-[38px]"
            >
              Cancel Session
            </Button>
          </div>

          {/* Exercise Instructions & Gentle Pacing Guidance */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-2 text-xs text-slate-700">
              <div className="flex items-center gap-2 font-semibold text-slate-900 text-sm">
                <BookOpen className="w-4 h-4 text-indigo-600 shrink-0" aria-hidden="true" />
                <span>Exercise Instructions</span>
              </div>
              <ol className="list-decimal list-inside space-y-1 text-slate-600 leading-relaxed">
                <li>Take a slow, comfortable breath before clicking Start Recording.</li>
                <li>Use a gentle vocal onset on the first word of each sentence.</li>
                <li>Pause naturally at commas and periods—you can also Pause/Resume the recorder.</li>
                <li>When finished, listen to your recording in the preview player before submitting.</li>
              </ol>
            </div>

            <div className="bg-emerald-50/70 border border-emerald-100 rounded-xl p-4 flex flex-col justify-between text-xs text-emerald-950">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 font-semibold text-emerald-900 text-sm">
                  <Heart className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                  <span>Pacing & Comfort Reminder</span>
                </div>
                <p className="text-emerald-800 leading-relaxed">
                  SpeakEase evaluates speech flow, prolongations, blocks, and pauses to support your practice—not as a timed test. If you feel tension on a word, ease off vocal pressure and take your time.
                </p>
              </div>
              <div className="pt-3 mt-2 border-t border-emerald-200/60 flex items-center justify-between text-[11px] text-emerald-800 font-medium">
                <span>Microphone Status:</span>
                <span>
                  {micPermissionStatus === "granted"
                    ? "Ready (Access Granted)"
                    : micPermissionStatus === "denied"
                    ? "Permission Blocked"
                    : "Browser Prompt on Start"}
                </span>
              </div>
            </div>
          </div>

          {/* Reading Passage Card */}
          <Card id="practice-reading-paragraph-card" className="border-slate-200 shadow-sm bg-white overflow-hidden">
            <div className="bg-slate-50/80 px-6 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-slate-600">
                <span className="font-semibold text-indigo-700">{practiceContent.category || "Practice Passage"}</span>
                <span aria-hidden="true">·</span>
                <span className="flex items-center gap-1 text-slate-500 font-medium">
                  <Clock className="w-3.5 h-3.5 text-slate-400" />
                  ~{estimatedMin}–{estimatedMin + 1} min ({wordCount} words)
                </span>
              </div>

              {step === "ready" && recordingState === "idle" && (
                <button
                  type="button"
                  onClick={() => setPracticeContent(getRandomPracticeParagraph(practiceContent.id))}
                  disabled={isLoadingContent}
                  className="flex items-center gap-1.5 text-slate-600 hover:text-indigo-600 font-medium transition-colors cursor-pointer min-h-[36px] px-2"
                  title="Change to another passage"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isLoadingContent ? "animate-spin" : ""}`} />
                  <span>New Passage</span>
                </button>
              )}
            </div>

            <CardContent className="p-6 sm:p-8 space-y-4">
              {practiceContent.targetFocus && (
                <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-800">
                  <Target className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                  <span>Practice Focus: {practiceContent.targetFocus}</span>
                </div>
              )}

              <p className="text-lg sm:text-xl text-slate-900 leading-relaxed font-normal pt-1 select-none">
                "{practiceContent.paragraph}"
              </p>
            </CardContent>
          </Card>

          {/* Interruption Banner (if mic unplugged mid-session) */}
          {interruptionNotice && (
            <div className="flex items-start gap-2.5 text-amber-900 bg-amber-50 px-4 py-3 rounded-xl text-xs border border-amber-200">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="space-y-0.5">
                <p className="font-semibold">Recording Interrupted</p>
                <p className="text-amber-800">{interruptionNotice}</p>
              </div>
            </div>
          )}

          {/* STAGE A: RECORDING CONTROLS (Shown during 'ready' and 'recording' steps) */}
          {(step === "ready" || step === "recording") && (
            <Card className="border-slate-200 shadow-sm bg-white">
              <CardContent className="p-6 sm:p-8 flex flex-col items-center text-center space-y-5">
                {/* Microphone Status Indicator Circle */}
                <div className="relative flex items-center justify-center">
                  <div
                    className={`w-20 h-20 rounded-full flex items-center justify-center transition-colors ${
                      recordingState === "recording"
                        ? "bg-red-50 text-red-600 ring-8 ring-red-100/70"
                        : recordingState === "paused"
                        ? "bg-amber-50 text-amber-600 ring-8 ring-amber-100/60"
                        : recordingState === "error" ||
                          recordingState === "denied" ||
                          recordingState === "unsupported"
                        ? "bg-red-50 text-red-600"
                        : "bg-indigo-50 text-indigo-600 ring-4 ring-indigo-50/50"
                    }`}
                    aria-hidden="true"
                  >
                    <Mic className="w-9 h-9" />
                  </div>
                </div>

                {/* Live Audio Waveform & Input Level Meter (Shown during recording or paused) */}
                {(recordingState === "recording" || recordingState === "paused") && (
                  <div className="w-full max-w-md space-y-2">
                    <div
                      className="flex items-end justify-center gap-1 h-14 px-4 py-2 bg-slate-50 border border-slate-200 rounded-xl"
                      aria-label="Live audio waveform visualizer"
                    >
                      {waveformBars.map((barHeight, i) => (
                        <div
                          key={i}
                          className={`w-1.5 rounded-full transition-transform duration-75 ${
                            recordingState === "paused"
                              ? "bg-amber-400"
                              : barHeight > 80
                              ? "bg-amber-500"
                              : "bg-indigo-600"
                          }`}
                          style={{
                            height: "100%",
                            transform: `scaleY(${Math.max(0.12, barHeight / 100)})`,
                            transformOrigin: "bottom",
                          }}
                        />
                      ))}
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500 px-1">
                      <span className="flex items-center gap-1">
                        <Volume2 className="w-3.5 h-3.5 text-slate-400" />
                        {inputLevelFeedback}
                      </span>
                      <span className="font-mono tabular-nums">Level: {audioLevel}%</span>
                    </div>
                  </div>
                )}

                {/* Accurate Active Timer Display */}
                <div
                  className="text-4xl sm:text-5xl font-light text-slate-900 font-mono tabular-nums tracking-tight"
                  aria-live="polite"
                  aria-atomic="true"
                  aria-label={`Recording duration: ${formatDuration(duration)}`}
                >
                  {formatDuration(duration)}
                </div>

                {/* Current Recording State Description */}
                <p className="text-slate-600 text-sm font-medium" aria-live="polite">
                  {recordingState === "idle"
                    ? "Ready to record — click Start Recording when you are comfortable"
                    : recordingState === "requesting"
                    ? "Requesting microphone access..."
                    : recordingState === "recording"
                    ? "Recording live — read the passage at your natural pace"
                    : recordingState === "paused"
                    ? "Recording paused — take a breath and click Resume when ready"
                    : recordingState === "unsupported"
                    ? "Browser audio recording is not available"
                    : recordingState === "denied"
                    ? "Microphone permission was blocked"
                    : recordingState === "error"
                    ? "Microphone or recording issue encountered"
                    : "Recording stopped"}
                </p>

                {/* Error & Permission Denied Messages */}
                {(recordingState === "error" || recordingState === "unsupported") && errorMsg && (
                  <div className="flex items-center justify-center gap-2 text-red-700 bg-red-50 px-4 py-3 rounded-xl text-sm mx-auto max-w-md border border-red-200">
                    <AlertCircle className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                {recordingState === "denied" && (
                  <div className="flex items-start gap-2.5 text-red-700 bg-red-50 px-4 py-3.5 rounded-xl text-xs max-w-md text-left mx-auto border border-red-200">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="space-y-1">
                      <p className="font-semibold text-red-900">Microphone Permission Denied</p>
                      <p className="text-red-800 leading-relaxed">
                        Your browser blocked access to the microphone. Click the lock or microphone icon in your browser's address bar, set Microphone to "Allow", and then click Try Again below.
                      </p>
                    </div>
                  </div>
                )}

                {/* Primary Recording Controls */}
                <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
                  {recordingState === "idle" ||
                  recordingState === "requesting" ||
                  recordingState === "error" ||
                  recordingState === "denied" ? (
                    <Button
                      onClick={startRecording}
                      disabled={recordingState === "requesting"}
                      size="lg"
                      className="bg-indigo-600 hover:bg-indigo-700 text-white rounded-full min-h-[48px] px-8 py-3 text-base font-semibold shadow-sm gap-2 cursor-pointer"
                      aria-label="Start practice recording"
                      id="practice-start-recording-btn"
                    >
                      {recordingState === "requesting" ? (
                        <>
                          <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
                          <span>Connecting Mic...</span>
                        </>
                      ) : (
                        <>
                          <Mic className="w-5 h-5" aria-hidden="true" />
                          <span>{recordingState === "denied" || recordingState === "error" ? "Try Again" : "Start Recording"}</span>
                        </>
                      )}
                    </Button>
                  ) : recordingState === "recording" || recordingState === "paused" ? (
                    <>
                      {/* Pause / Resume Toggle */}
                      {recordingState === "recording" ? (
                        <Button
                          type="button"
                          onClick={pauseRecording}
                          variant="outline"
                          size="lg"
                          className="rounded-full min-h-[48px] px-6 py-3 text-sm font-semibold border-slate-300 text-slate-700 hover:bg-slate-50 gap-2 cursor-pointer"
                          id="practice-pause-recording-btn"
                        >
                          <Pause className="w-4 h-4" aria-hidden="true" />
                          <span>Pause</span>
                        </Button>
                      ) : (
                        <Button
                          type="button"
                          onClick={resumeRecording}
                          size="lg"
                          className="rounded-full min-h-[48px] px-6 py-3 text-sm font-semibold bg-amber-600 hover:bg-amber-700 text-white gap-2 cursor-pointer"
                          id="practice-resume-recording-btn"
                        >
                          <Play className="w-4 h-4 fill-current" aria-hidden="true" />
                          <span>Resume</span>
                        </Button>
                      )}

                      {/* Stop & Review Button */}
                      <Button
                        type="button"
                        onClick={stopRecording}
                        size="lg"
                        variant="outline"
                        className="border-2 border-red-500 bg-white hover:bg-red-50 hover:text-red-700 text-red-600 rounded-full min-h-[48px] px-7 py-3 text-sm font-bold gap-2 shadow-xs cursor-pointer"
                        aria-label="Stop practice recording and review"
                        id="practice-stop-recording-btn"
                      >
                        <Square className="w-4 h-4 fill-current" aria-hidden="true" />
                        <span>Stop & Review</span>
                      </Button>

                      {/* Discard / Cancel Recording Button */}
                      <Button
                        type="button"
                        onClick={cancelActiveRecording}
                        variant="outline"
                        size="lg"
                        className="rounded-full min-h-[48px] px-5 py-3 text-xs font-medium text-slate-500 hover:text-slate-800 border-slate-200 cursor-pointer"
                        id="practice-discard-recording-btn"
                      >
                        Discard
                      </Button>
                    </>
                  ) : null}
                </div>
              </CardContent>
            </Card>
          )}

          {/* STAGE B: PRE-SUBMISSION AUDIO REVIEW & RETAKE ('review' step) */}
          {step === "review" && (
            <Card id="practice-review-card" className="border-indigo-200 shadow-sm bg-white">
              <CardContent className="p-6 sm:p-8 space-y-6">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 border-b border-slate-100 pb-4">
                  <div>
                    <h2 className="text-lg font-bold text-slate-900">Review Your Recording</h2>
                    <p className="text-xs text-slate-500">
                      Listen to your recorded audio below before submitting it for speech analysis, or retake if needed.
                    </p>
                  </div>
                  <div className="flex items-center gap-3 text-xs text-slate-600 font-mono tabular-nums">
                    <span>Duration: {formatDuration(duration)}</span>
                    <span aria-hidden="true">·</span>
                    <span>Size: {formatFileSize(recordedFileSize)}</span>
                    <span aria-hidden="true">·</span>
                    <span className="uppercase">{recordedExtension}</span>
                  </div>
                </div>

                {/* Pre-Submission Audio Player */}
                {previewUrl && (
                  <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
                    <div className="flex items-center gap-4">
                      <button
                        type="button"
                        onClick={togglePreviewPlayback}
                        className="w-11 h-11 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white flex items-center justify-center shrink-0 transition-colors cursor-pointer focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
                        aria-label={isPreviewPlaying ? "Pause preview" : "Play recorded audio preview"}
                        id="practice-preview-play-btn"
                      >
                        {isPreviewPlaying ? (
                          <Pause className="w-5 h-5" />
                        ) : (
                          <Play className="w-5 h-5 ml-0.5 fill-current" />
                        )}
                      </button>

                      <div className="flex-1 space-y-1">
                        <input
                          type="range"
                          min={0}
                          max={Math.max(1, duration)}
                          step={0.1}
                          value={previewProgress}
                          onChange={handlePreviewSeek}
                          className="w-full h-2 bg-slate-200 rounded-lg appearance-none cursor-pointer accent-indigo-600"
                          aria-label="Seek preview audio"
                        />
                        <div className="flex justify-between text-xs font-mono tabular-nums text-slate-500">
                          <span>{formatDuration(Math.floor(previewProgress))}</span>
                          <span>{formatDuration(duration)}</span>
                        </div>
                      </div>
                    </div>

                    <audio
                      ref={previewAudioRef}
                      src={previewUrl}
                      onTimeUpdate={() => {
                        if (previewAudioRef.current) {
                          setPreviewProgress(previewAudioRef.current.currentTime);
                        }
                      }}
                      onEnded={() => {
                        setIsPreviewPlaying(false);
                        setPreviewProgress(0);
                      }}
                      className="hidden"
                    />
                  </div>
                )}

                {duration < 2 && (
                  <div className="flex items-start gap-2 text-amber-800 bg-amber-50 p-3 rounded-lg border border-amber-200 text-xs">
                    <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                    <span>
                      This recording is very short ({formatDuration(duration)}). For accurate speaking rate and disfluency analysis, we recommend recording at least 5–10 seconds of speech.
                    </span>
                  </div>
                )}

                {errorMsg && (
                  <div className="flex items-center gap-2 text-red-700 bg-red-50 p-3 rounded-lg border border-red-200 text-xs">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    <span>{errorMsg}</span>
                  </div>
                )}

                {/* Review Actions: Retake vs Submit */}
                <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-2">
                  <div className="flex items-center gap-2 w-full sm:w-auto">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={handleRetakeRecording}
                      className="w-full sm:w-auto min-h-[44px] px-5 text-sm font-medium gap-2 border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer"
                      id="practice-retake-btn"
                    >
                      <RotateCcw className="w-4 h-4" />
                      <span>Retake Recording</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={handleCancel}
                      className="w-full sm:w-auto min-h-[44px] px-4 text-sm text-slate-500 hover:text-slate-800 border-slate-200 cursor-pointer"
                    >
                      Cancel
                    </Button>
                  </div>

                  <Button
                    type="button"
                    onClick={handleSubmitRecording}
                    className="w-full sm:w-auto min-h-[44px] px-7 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold gap-2 shadow-sm cursor-pointer"
                    id="practice-submit-recording-btn"
                  >
                    <UploadCloud className="w-4 h-4" />
                    <span>Submit & Analyze Recording</span>
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      )}

      {/* 3. UPLOADING STATE */}
      {step === "uploading" && (
        <Card className="border-slate-200 shadow-sm max-w-xl mx-auto bg-white animate-in fade-in duration-200">
          <CardContent className="flex flex-col items-center text-center space-y-5 py-16 px-6">
            <div className="bg-indigo-50 w-16 h-16 rounded-full flex items-center justify-center">
              <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-xl font-bold text-slate-900">Uploading Recording Securely</h2>
              <p className="text-slate-600 text-sm max-w-sm">
                Encrypting and saving your {formatDuration(duration)} voice recording ({formatFileSize(recordedFileSize)}) to your private clinical storage...
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 4. ANALYZING STATE */}
      {step === "analyzing" && (
        <Card className="border-slate-200 shadow-sm max-w-xl mx-auto bg-white animate-in fade-in duration-200">
          <CardContent className="flex flex-col items-center text-center space-y-5 py-16 px-6">
            <div className="bg-indigo-50 w-16 h-16 rounded-full flex items-center justify-center">
              <Loader2 className="w-8 h-8 text-indigo-600 animate-spin" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-xl font-bold text-slate-900">Analyzing Speech & Acoustic Patterns</h2>
              <p className="text-slate-600 text-sm max-w-md">
                Your recording has been safely stored. Evaluating speaking rate, repetitions, prolongations, blocks, and pauses against your practice passage...
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 5. COMPLETED CONFIRMATION STATE */}
      {step === "completed" && (
        <Card className="border-emerald-200 shadow-sm max-w-xl mx-auto bg-white animate-in fade-in duration-200">
          <CardContent className="flex flex-col items-center text-center space-y-4 py-14 px-6">
            <div className="bg-emerald-50 w-16 h-16 rounded-full flex items-center justify-center">
              <CheckCircle2 className="w-8 h-8 text-emerald-600" />
            </div>
            <div className="space-y-1">
              <h2 className="text-xl font-bold text-slate-900">Recording Saved & Analysis Complete</h2>
              <p className="text-slate-600 text-sm">Opening your detailed practice session report...</p>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 6. UPLOAD FAILURE STATE — Never shows fake analysis results */}
      {step === "upload_error" && (
        <Card className="border-red-200 shadow-sm text-center max-w-xl mx-auto bg-white animate-in fade-in duration-200">
          <CardContent className="pt-8 pb-8 px-6 space-y-6">
            <div className="mx-auto bg-red-50 w-16 h-16 rounded-full flex items-center justify-center">
              <XCircle className="w-8 h-8 text-red-600" aria-hidden="true" />
            </div>
            <div className="space-y-2">
              <h2 className="text-xl font-bold text-slate-900">Recording Upload Failed</h2>
              <p className="text-slate-600 max-w-md mx-auto text-sm">
                We could not upload your audio recording to secure storage. No analysis result was generated. Your recording is still preserved in browser memory so you can retry uploading or retake it.
              </p>
              {errorMsg && (
                <p className="text-xs text-red-800 bg-red-50 p-2.5 rounded-lg border border-red-200 font-mono">
                  {errorMsg}
                </p>
              )}
            </div>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
              <Button
                variant="outline"
                onClick={() => setStep("review")}
                className="w-full sm:w-auto min-h-[44px] px-5 text-sm font-medium"
              >
                Back to Review Player
              </Button>
              <Button
                variant="outline"
                onClick={handleRetakeRecording}
                className="w-full sm:w-auto min-h-[44px] px-5 text-sm font-medium gap-1.5"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Retake Recording</span>
              </Button>
              <Button
                onClick={handleSubmitRecording}
                className="w-full sm:w-auto min-h-[44px] px-6 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold gap-1.5"
              >
                <UploadCloud className="w-4 h-4" />
                <span>Retry Upload</span>
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* 7. PROCESSING ERROR STATE — Audio was saved, but AI analysis failed */}
      {step === "processing_error" && (
        <Card className="border-slate-200 shadow-sm text-center max-w-xl mx-auto bg-white animate-in fade-in duration-200">
          <CardContent className="pt-8 pb-8 px-6 space-y-6">
            <div className="mx-auto bg-amber-50 w-16 h-16 rounded-full flex items-center justify-center">
              <AlertCircle className="w-8 h-8 text-amber-600" aria-hidden="true" />
            </div>
            <div className="space-y-2">
              <h2 className="text-xl font-bold text-slate-900">Speech Analysis Temporarily Unavailable</h2>
              <p className="text-slate-600 max-w-md mx-auto text-sm">
                Your session audio was securely uploaded and saved to your history, but the speech analysis service encountered an issue. You can retry analysis now, retake the recording, or view your saved session.
              </p>
              {errorMsg && (
                <p className="text-xs text-amber-800 bg-amber-50 p-2.5 rounded-lg border border-amber-200 font-mono">
                  {errorMsg}
                </p>
              )}
            </div>
            <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
              <Button
                variant="outline"
                onClick={handleRetakeRecording}
                className="w-full sm:w-auto min-h-[44px] px-5 text-sm font-medium gap-1.5"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Retake Recording</span>
              </Button>
              {sessionId && (
                <Link
                  to={`/practice/${sessionId}`}
                  className="inline-flex h-11 px-5 border border-slate-300 hover:bg-slate-50 text-slate-700 rounded-xl items-center justify-center text-sm font-semibold transition-colors w-full sm:w-auto"
                >
                  View Saved Recording
                </Link>
              )}
              <Button
                onClick={handleRetryAnalysisOnly}
                className="w-full sm:w-auto min-h-[44px] px-6 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold"
              >
                Retry Analysis
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
