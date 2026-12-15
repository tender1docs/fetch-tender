# One image runs both the dashboard (api) and the worker.
FROM node:22-bookworm-slim
# LibreOffice reads old Word files. No web browser is installed or needed.
# Python reads the code in a captcha picture so documents behind one arrive without a person.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libreoffice-writer-nogui fonts-dejavu-core ca-certificates \
    python3 python3-opencv python3-pip \
 && PIP_BREAK_SYSTEM_PACKAGES=1 pip install --no-cache-dir --no-compile onnxruntime==1.32.0 \
 && rm -rf /var/lib/apt/lists/* /root/.cache
WORKDIR /app
COPY . .
# The app runs as an ordinary user, so the folders it writes to must belong to that user.
RUN npm ci && npm run build -w @tender/web && mkdir -p /data/storage /data/backups && chown -R node:node /data
ENV STORAGE_DIR=/data/storage BACKUP_DIR=/data/backups HOST=0.0.0.0
USER node
# Node is started directly, so a "stop" request reaches the app and not a wrapper.
CMD ["node", "--import", "tsx", "apps/api/src/main.ts"]
