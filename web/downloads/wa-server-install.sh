#!/usr/bin/env bash
# FollowFK WhatsApp server (Evolution API v2.3.8) — one command on a fresh Ubuntu 22.04/24.04 VPS:
#   curl -fsSL https://followfk.github.io/downloads/wa-server-install.sh | sudo bash
# or copy this file to the server and run:  sudo bash install.sh
#
# What it does: installs Docker, starts Evolution API + Postgres + Redis + Caddy (free HTTPS),
# and prints the URL and API key to paste into FollowFK → WhatsApp agent → Setup.
# No domain needed: the address is <server-ip>.sslip.io (free, points to your IP).
set -euo pipefail

DIR=/opt/followfk-wa
mkdir -p "$DIR"
cd "$DIR"

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker…"
  curl -fsSL https://get.docker.com | sh
fi

IP=$(curl -fsS4 https://api.ipify.org || hostname -I | awk '{print $1}')
HOST="${IP//./-}.sslip.io"

if [ ! -f .env ]; then
  KEY=$(openssl rand -hex 24)
  PG=$(openssl rand -hex 16)
  cat > .env <<EOF
SERVER_TYPE=http
SERVER_PORT=8080
SERVER_URL=https://${HOST}
AUTHENTICATION_API_KEY=${KEY}
AUTHENTICATION_EXPOSE_IN_FETCH_INSTANCES=false
POSTGRES_PASSWORD=${PG}
DATABASE_ENABLED=true
DATABASE_PROVIDER=postgresql
DATABASE_CONNECTION_URI=postgresql://evolution:${PG}@postgres:5432/evolution?schema=public
DATABASE_CONNECTION_CLIENT_NAME=followfk
DATABASE_SAVE_DATA_INSTANCE=true
DATABASE_SAVE_DATA_NEW_MESSAGE=false
DATABASE_SAVE_MESSAGE_UPDATE=false
DATABASE_SAVE_DATA_CONTACTS=false
DATABASE_SAVE_DATA_CHATS=false
DATABASE_SAVE_DATA_LABELS=false
DATABASE_SAVE_DATA_HISTORIC=false
CACHE_REDIS_ENABLED=true
CACHE_REDIS_URI=redis://redis:6379/6
CACHE_REDIS_PREFIX_KEY=evolution
CACHE_LOCAL_ENABLED=false
CONFIG_SESSION_PHONE_CLIENT=Chrome
CONFIG_SESSION_PHONE_NAME=Chrome
WEBHOOK_GLOBAL_ENABLED=false
TELEMETRY_ENABLED=false
LOG_LEVEL=ERROR,WARN
DEL_INSTANCE=false
EOF
  chmod 600 .env
fi

cat > Caddyfile <<EOF
${HOST} {
  reverse_proxy evolution:8080
}
EOF

cat > docker-compose.yml <<'EOF'
services:
  evolution:
    image: evoapicloud/evolution-api:v2.3.8
    restart: unless-stopped
    env_file: .env
    depends_on:
      postgres: { condition: service_healthy }
      redis: { condition: service_started }
    volumes: [ "instances:/evolution/instances" ]
  postgres:
    image: postgres:15-alpine
    restart: unless-stopped
    environment:
      POSTGRES_DB: evolution
      POSTGRES_USER: evolution
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
    volumes: [ "pg:/var/lib/postgresql/data" ]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U evolution -d evolution"]
      interval: 5s
      retries: 20
  redis:
    image: redis:7-alpine
    restart: unless-stopped
    command: ["redis-server", "--appendonly", "yes"]
    volumes: [ "redis:/data" ]
  caddy:
    image: caddy:2-alpine
    restart: unless-stopped
    ports: [ "80:80", "443:443" ]
    volumes: [ "./Caddyfile:/etc/caddy/Caddyfile:ro", "caddy:/data" ]
volumes: { instances: {}, pg: {}, redis: {}, caddy: {} }
EOF

# firewall: only web ports (and SSH) open
if command -v ufw >/dev/null 2>&1; then ufw allow 22/tcp >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; fi

docker compose up -d
echo "Waiting for the server to start…"
for i in $(seq 1 60); do
  if curl -fsS "https://${HOST}/" >/dev/null 2>&1; then break; fi
  sleep 3
done

KEY=$(grep '^AUTHENTICATION_API_KEY=' .env | cut -d= -f2)
echo
echo "=============================================================="
echo " FollowFK WhatsApp server is ready."
echo " Paste these in FollowFK → WhatsApp agent → Setup:"
echo
echo "   Server URL : https://${HOST}"
echo "   API key    : ${KEY}"
echo "=============================================================="
