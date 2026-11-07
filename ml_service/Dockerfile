# Production Dockerfile for SpeakEase Python ML Service on Railway
FROM python:3.11-slim

# Prevent Python from writing .pyc files and enable unbuffered stdout/stderr logging
ENV PYTHONDONTWRITEBYTECODE=1
ENV PYTHONUNBUFFERED=1

# Set working directory to /app
WORKDIR /app

# Install FFmpeg via apt-get for audio decoding and clean apt caches
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# Copy and install Python dependencies from requirements.txt
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# Copy the remaining ML service files into the container
COPY . .

# Expose default port (documented; overridden at runtime by Railway)
EXPOSE 8001

# Start the FastAPI application via Uvicorn bound to 0.0.0.0 and Railway's dynamic PORT
CMD ["sh", "-c", "uvicorn app:app --host 0.0.0.0 --port ${PORT:-8001}"]
