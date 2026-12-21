FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir faster-whisper yt-dlp
RUN useradd --create-home --uid 10001 app && mkdir -p /models && chown app /models
WORKDIR /app
COPY server.py .
USER app
ENV PYTHONUNBUFFERED=1
EXPOSE 8090
CMD ["python", "server.py"]
