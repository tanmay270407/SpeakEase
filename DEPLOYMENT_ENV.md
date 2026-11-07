# SpeakEase Production Deployment Environment Configuration

This document lists the required and optional server-side and client-side environment variables needed for deploying SpeakEase (e.g., on Vercel, Google Cloud Run, AWS, or Docker).

> **IMPORTANT SECURITY NOTE**: Never commit actual API keys or secrets to source control. Set these values in your hosting provider's secure Environment Variables dashboard.

---

## 1. Multi-AI Processing Pipeline (Server-Side Secrets)

These secrets are strictly processed by backend server routines (`server.ts`, `src/services/ai/*`) and are **never** exposed to the client bundle.

| Variable Name | Required / Optional | Description |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | **Required** | Google Gemini API key for deep speech reasoning, clinical observations, personalized practice recommendations, and fallback speech transcription. |
| `GROQ_API_KEY` | **Optional** (Has Fallback) | Groq API key for primary Whisper-large-v3-turbo speech-to-text transcription and fast language structuring. If absent, the pipeline automatically falls back to Gemini speech transcription and local deterministic parsing. |

---

## 2. Database & Corsair Integration (Server-Side)

| Variable Name | Required / Optional | Description |
| :--- | :--- | :--- |
| `DATABASE_URL` | **Required** | PostgreSQL connection URI for Supabase transaction pooler or direct database connection. |
| `CORSAIR_API_KEY` | **Required for SLP Assistant** | Corsair MCP platform API key for clinician assistant tools. |
| `CORSAIR_SIGNING_SECRET` | **Required for SLP Assistant** | Webhook / request signing secret for Corsair integrations. |
| `CORSAIR_KEK` | **Required for SLP Assistant** | Key Encryption Key for Corsair account storage. |

---

## 3. Supabase Frontend Authentication (Client-Side)

These public identifiers are used by the Supabase JavaScript client in the browser.

| Variable Name | Required / Optional | Description |
| :--- | :--- | :--- |
| `VITE_SUPABASE_URL` | **Required** | Your Supabase project URL (e.g., `https://xyzcompany.supabase.co`). |
| `VITE_SUPABASE_ANON_KEY` | **Required** | Your Supabase project public anonymous key (browser safe with RLS). |

---

## 4. Multi-AI Pipeline Architecture Summary

```
PATIENT VOICE RECORDING
          ↓
     GROQ WHISPER
 (Primary Voice → Text)
  [Gemini Fallback]
          ↓
     GROQ / FAST
  (Fast Structuring)
          ↓
        GEMINI
   (Deep Reasoning)
          ↓
       SUPABASE
  (Source of Truth)
          ↓
   PATIENT & SLP DASHBOARDS
```

* **Graceful Fallbacks**: If `GROQ_API_KEY` is omitted or temporarily unreachable, the built-in Gemini multimodal speech transcription engine and local structuring fallback ensure seamless patient practice without interruption.
