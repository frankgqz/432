FROM python:3.12-slim
WORKDIR /app
# the import job's tools: ffmpeg (loudnorm), yt-dlp (the fetch) + deno (the
# youtube challenge solver; yt-dlp's ejs component runs on it)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg curl unzip ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir yt-dlp
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y
COPY server.py job.py analyze.ts tuning.ts loudness.ts ./
ENV SHELF_DIR=/shelf PORT=8080
EXPOSE 8080
CMD ["python", "server.py"]