# Dockerfile — déploiement conteneurisé (optionnel).
#
# Sur Oracle Cloud, préfère l'installation native : `installation native documentée dans le dépôt`.
# Elle consomme moins de RAM, démarre plus vite, et les enregistrements sont
# directement accessibles en SFTP sans passer par un volume Docker.
#
# Ce Dockerfile reste fourni pour un hébergeur PaaS ou une stack Docker existante.

FROM node:22-bookworm-slim

# streamlink résout l'URL du flux Twitch en contournant le filtrage anti-bot
# ("Client Integrity") que Twitch applique aux appels directs à son API interne.
# yt-dlp sert de solution de secours. ffmpeg vient d'apt et non du paquet npm
# ffmpeg-static, qui provoquait des SIGSEGV sur certaines infrastructures.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip ffmpeg ca-certificates \
    && pip3 install --no-cache-dir --break-system-packages streamlink yt-dlp \
    && apt-get purge -y python3-pip \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

# Monte un volume sur /data pour que les enregistrements survivent au conteneur.
ENV RECORD_WORK_DIR=/data/work \
    RECORD_LOCAL_DIR=/data/vods \
    RECORD_STORAGE=local
RUN mkdir -p /data/work /data/vods
VOLUME ["/data"]

CMD ["node", "--max-old-space-size=1024", "src/index.js"]
