# syntax=docker/dockerfile:1
FROM python:3.12-slim

# Prevent .pyc files and enable unbuffered real-time container logs
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    FLASK_HOST=0.0.0.0 \
    FLASK_PORT=5001

WORKDIR /app

# Install minimal system dependencies & curl for container healthchecks
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

# Copy requirements first to maximize Docker layer caching
COPY requirements.txt /app/requirements.txt

# Install app dependencies + Gunicorn (pinned) for production SSE streaming
RUN pip install --upgrade pip && \
    pip install -r requirements.txt gunicorn==27.0.1

# Copy application source
COPY . /app

# Run as an unprivileged user for container security
RUN useradd --create-home --shell /bin/bash sauron && \
    chown -R sauron:sauron /app
USER sauron

EXPOSE 5001

# Healthcheck against the lightweight liveness route (no template render, no DB round-trip)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD curl -fsS http://127.0.0.1:${FLASK_PORT}/healthz > /dev/null || exit 1

# IMPORTANT: Keep --workers 1 so in-memory SSE EventBroadcaster & scan state stay unified,
# while --threads 16 + --timeout 0 handle concurrent long-lived /stream SSE clients smoothly.
CMD ["sh", "-c", "gunicorn --bind ${FLASK_HOST}:${FLASK_PORT} --workers 1 --threads 16 --timeout 0 app:app"]
