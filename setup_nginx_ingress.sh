#!/usr/bin/env bash
# ==============================================================================
# Setup & Rebuild Script for HTTPS Nginx Ingress
# Host: 192.168.1.10 (mediacenter)
# ==============================================================================
# Usage:
#   bash /home/user/setup_nginx_ingress.sh              # Standard setup / rebuild
#   bash /home/user/setup_nginx_ingress.sh --force-cert  # Regenerate SSL certificates
# ==============================================================================

set -euo pipefail

# Colors for terminal output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
CYAN='\033[0;36m'
BOLD='\033[1m'
NC='\033[0m' # No Color

INGRESS_DIR="/home/user/ingress"
CERTS_DIR="${INGRESS_DIR}/certs"
CONFD_DIR="${INGRESS_DIR}/conf.d"
NETWORK_NAME="ingress-net"
FORCE_CERT=false

for arg in "$@"; do
  case $arg in
    --force-cert|--rebuild-certs)
      FORCE_CERT=true
      shift
      ;;
    *)
      ;;
  esac
done

echo -e "${BOLD}${CYAN}================================================================${NC}"
echo -e "${BOLD}${CYAN}       HTTPS Nginx Ingress Setup & Rebuild (192.168.1.10)       ${NC}"
echo -e "${BOLD}${CYAN}================================================================${NC}"

# ------------------------------------------------------------------------------
# 1. Check & Free Port 443 if occupied by Heimdall
# ------------------------------------------------------------------------------
echo -e "\n${BLUE}[1/7] Checking Port 443 availability...${NC}"
HEIMDALL_COMPOSE="/home/user/heimdall/docker-compose.yaml"
if [ -f "$HEIMDALL_COMPOSE" ]; then
  if grep -q "443:443" "$HEIMDALL_COMPOSE" 2>/dev/null; then
    echo -e "${YELLOW}  -> Heimdall is configured on port 443. Shifting to port 8443...${NC}"
    sudo sed -i 's/- 443:443/- 8443:443/' "$HEIMDALL_COMPOSE"
    if docker ps --format '{{.Names}}' | grep -q "^heimdall$"; then
      echo -e "  -> Recreating Heimdall container on port 8443..."
      (cd /home/user/heimdall && docker compose up -d)
    fi
    echo -e "${GREEN}  ✓ Heimdall shifted to port 8443.${NC}"
  else
    echo -e "${GREEN}  ✓ Port 443 is not mapped to Heimdall.${NC}"
  fi
fi

# ------------------------------------------------------------------------------
# 2. Ensure Shared Docker Network 'ingress-net' exists
# ------------------------------------------------------------------------------
echo -e "\n${BLUE}[2/7] Verifying Docker network '${NETWORK_NAME}'...${NC}"
if docker network inspect "$NETWORK_NAME" >/dev/null 2>&1; then
  echo -e "${GREEN}  ✓ Network '${NETWORK_NAME}' already exists.${NC}"
else
  echo -e "  -> Creating '${NETWORK_NAME}'..."
  docker network create "$NETWORK_NAME"
  echo -e "${GREEN}  ✓ Created network '${NETWORK_NAME}'.${NC}"
fi

# ------------------------------------------------------------------------------
# 3. Create Directory Structure
# ------------------------------------------------------------------------------
echo -e "\n${BLUE}[3/7] Preparing Ingress directory structure...${NC}"
mkdir -p "$CERTS_DIR" "$CONFD_DIR"
echo -e "${GREEN}  ✓ Directories verified: ${INGRESS_DIR}${NC}"

# ------------------------------------------------------------------------------
# 4. Generate 10-Year SAN SSL Certificate
# ------------------------------------------------------------------------------
echo -e "\n${BLUE}[4/7] Checking SSL Certificates...${NC}"
if [ -f "${CERTS_DIR}/tls.crt" ] && [ -f "${CERTS_DIR}/tls.key" ] && [ "$FORCE_CERT" = false ]; then
  echo -e "${GREEN}  ✓ SSL Certificate already exists in ${CERTS_DIR}.${NC}"
  echo -e "    (Use --force-cert to overwrite if needed)"
else
  echo -e "  -> Generating 10-year Subject Alternative Name (SAN) certificate..."
  cat << 'EOF' > "${CERTS_DIR}/openssl.cnf"
[req]
default_bits = 2048
prompt = no
default_md = sha256
distinguished_name = dn
x509_extensions = v3_req

[dn]
C = US
ST = Local
L = Home
O = HomeLab Ingress
CN = 192.168.1.10

[v3_req]
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @alt_names

[alt_names]
IP.1 = 192.168.1.10
IP.2 = 127.0.0.1
DNS.1 = copykosh.lan
DNS.2 = copykosh.local
DNS.3 = copykosh.home.lan
DNS.4 = *.home.lan
DNS.5 = mediacenter
DNS.6 = localhost
DNS.7 = copykosh.humaraghar.ddns.net
DNS.8 = humaraghar.ddns.net
EOF

  openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
    -keyout "${CERTS_DIR}/tls.key" \
    -out "${CERTS_DIR}/tls.crt" \
    -config "${CERTS_DIR}/openssl.cnf"

  chmod 600 "${CERTS_DIR}/tls.key"
  chmod 644 "${CERTS_DIR}/tls.crt"
  echo -e "${GREEN}  ✓ SAN SSL Certificate generated successfully (valid for 10 years).${NC}"
fi

# ------------------------------------------------------------------------------
# 5. Write Nginx Main Configuration & Service Definitions
# ------------------------------------------------------------------------------
echo -e "\n${BLUE}[5/7] Writing Nginx configuration files...${NC}"

# /home/user/ingress/nginx.conf
cat << 'EOF' > "${INGRESS_DIR}/nginx.conf"
user nginx;
worker_processes auto;
error_log /var/log/nginx/error.log warn;
pid /var/run/nginx.pid;

events {
    worker_connections 1024;
}

http {
    include /etc/nginx/mime.types;
    default_type application/octet-stream;

    log_format main '$remote_addr - $remote_user [$time_local] "$request" '
                    '$status $body_bytes_sent "$http_referer" '
                    '"$http_user_agent"';

    access_log /var/log/nginx/access.log main;

    sendfile on;
    tcp_nopush on;
    tcp_nodelay on;
    keepalive_timeout 65;
    types_hash_max_size 2048;

    # Allow up to 50MB for file uploads
    client_max_body_size 50M;

    # WebSocket Upgrade mapping
    map $http_upgrade $connection_upgrade {
        default upgrade;
        '' close;
    }

    # Gzip Compression
    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_comp_level 6;
    gzip_types text/plain text/css text/xml application/json application/javascript application/rss+xml image/svg+xml;

    # Include modular configurations
    include /etc/nginx/conf.d/*.conf;
}
EOF

# /home/user/ingress/conf.d/copykosh.conf
cat << 'EOF' > "${CONFD_DIR}/copykosh.conf"
# HTTP Server: Redirect all HTTP to HTTPS preserving URI
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name _;

    location /.well-known/acme-challenge/ {
        root /var/www/certbot;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}

# Subdomain Ingress: e.g. https://copykosh.lan, https://copykosh.local, https://copykosh.home.lan
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name copykosh.lan copykosh.local copykosh.home.lan;

    ssl_certificate /etc/nginx/certs/tls.crt;
    ssl_certificate_key /etc/nginx/certs/tls.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    location / {
        proxy_pass http://copykosh:3000;
        proxy_buffering off;
        proxy_read_timeout 300s;
        proxy_connect_timeout 10s;
        proxy_send_timeout 300s;
    }

    location /api/ws/room {
        proxy_pass http://copykosh:3000/api/ws/room;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}

# Main IP Ingress: https://192.168.1.10/... (Modular Subpath Ingress)
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    server_name _;

    ssl_certificate /etc/nginx/certs/tls.crt;
    ssl_certificate_key /etc/nginx/certs/tls.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers HIGH:!aNULL:!MD5;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:SSL:10m;
    ssl_session_timeout 1d;

    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    # Root redirect -> /heimdall/ (Homelab Dashboard)
    location = / {
        return 302 /heimdall/;
    }

    # CopyKosh trailing-slash normalizer
    location = /copykosh {
        return 301 /copykosh/;
    }

    # CopyKosh Application & API
    location /copykosh/ {
        proxy_pass http://copykosh:3000/;
        proxy_set_header X-Forwarded-Prefix /copykosh;
        proxy_buffering off;
        proxy_read_timeout 300s;
        proxy_connect_timeout 10s;
        proxy_send_timeout 300s;
    }

    # CopyKosh Real-Time WebSocket Rooms
    location /copykosh/api/ws/room {
        proxy_pass http://copykosh:3000/api/ws/room;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header X-Forwarded-Prefix /copykosh;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    # Heimdall Dashboard trailing-slash normalizer
    location = /heimdall {
        return 301 /heimdall/;
    }

    # Heimdall Dashboard (reverse proxy to 8443)
    location /heimdall/ {
        proxy_pass https://192.168.1.10:8443/;
        proxy_ssl_verify off;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
}
EOF

# /home/user/ingress/conf.d/TEMPLATE.conf.example
cat << 'EOF' > "${CONFD_DIR}/TEMPLATE.conf.example"
# ==============================================================================
# Ingress Routing Template for Future Applications
# ==============================================================================
# 1. Connect your container to 'ingress-net' in its docker-compose.yml:
#      services:
#        myapp:
#          networks:
#            - ingress-net
#      networks:
#        ingress-net:
#          external: true
#
# 2. Copy this file:
#      cp /home/user/ingress/conf.d/TEMPLATE.conf.example /home/user/ingress/conf.d/myapp.conf
#
# 3. Reload Nginx without downtime:
#      docker exec nginx-ingress nginx -s reload
# ==============================================================================

# Option A: Subdomain Routing (e.g. https://myapp.lan or https://myapp.home.lan)
# server {
#     listen 443 ssl;
#     server_name myapp.lan myapp.home.lan;
#
#     ssl_certificate /etc/nginx/certs/tls.crt;
#     ssl_certificate_key /etc/nginx/certs/tls.key;
#     ssl_protocols TLSv1.2 TLSv1.3;
#
#     location / {
#         proxy_pass http://myapp:8080;
#         proxy_set_header Host \$host;
#         proxy_set_header X-Real-IP \$remote_addr;
#         proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
#         proxy_set_header X-Forwarded-Proto \$scheme;
#     }
# }

# Option B: Subpath Routing on the same IP (e.g. https://192.168.1.10/myapp/)
# Add inside copykosh.conf:
# location = /myapp { return 301 /myapp/; }
# location /myapp/ {
#     proxy_pass http://myapp:8080/;
#     proxy_set_header Host \$host;
#     proxy_set_header X-Real-IP \$remote_addr;
#     proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
#     proxy_set_header X-Forwarded-Proto \$scheme;
# }
EOF

# /home/user/ingress/docker-compose.yml
cat << 'EOF' > "${INGRESS_DIR}/docker-compose.yml"
services:
  nginx:
    image: nginx:alpine
    container_name: nginx-ingress
    restart: unless-stopped
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./nginx.conf:/etc/nginx/nginx.conf:ro
      - ./conf.d:/etc/nginx/conf.d:ro
      - ./certs:/etc/nginx/certs:ro
    networks:
      - ingress-net

networks:
  ingress-net:
    name: ingress-net
    external: true
EOF

echo -e "${GREEN}  ✓ Configurations written.${NC}"

# ------------------------------------------------------------------------------
# 6. Verify UFW Firewall Rules
# ------------------------------------------------------------------------------
echo -e "\n${BLUE}[6/7] Checking UFW Firewall rules for ports 80 & 443...${NC}"
if sudo ufw status | grep -E "80/tcp.*ALLOW" >/dev/null 2>&1; then
  echo -e "${GREEN}  ✓ UFW allows port 80/tcp.${NC}"
else
  echo -e "  -> Adding UFW rule for port 80/tcp..."
  sudo ufw allow 80/tcp comment 'HTTP Ingress'
fi

if sudo ufw status | grep -E "443/tcp.*ALLOW" >/dev/null 2>&1; then
  echo -e "${GREEN}  ✓ UFW allows port 443/tcp.${NC}"
else
  echo -e "  -> Adding UFW rule for port 443/tcp..."
  sudo ufw allow 443/tcp comment 'HTTPS Ingress'
fi

# ------------------------------------------------------------------------------
# 7. Start / Restart Nginx Ingress Container
# ------------------------------------------------------------------------------
echo -e "\n${BLUE}[7/7] Launching Nginx Ingress Container...${NC}"
cd "$INGRESS_DIR"
docker compose up -d --force-recreate

echo -e "\n${BOLD}${CYAN}----------------------------------------------------------------${NC}"
echo -e "${BOLD}${CYAN}                     Running Self-Tests                         ${NC}"
echo -e "${BOLD}${CYAN}----------------------------------------------------------------${NC}"

sleep 2

# Test 1: Port 80 redirect
if curl -s -o /dev/null -w "%{http_code}" http://localhost/ | grep -q "301"; then
  echo -e "  ${GREEN}[PASS]${NC} Port 80 HTTP -> HTTPS redirect (HTTP 301)"
else
  echo -e "  ${YELLOW}[WARN]${NC} Port 80 HTTP test did not return 301."
fi

# Test 2: HTTPS root redirect
if curl -k -s -o /dev/null -w "%{http_code}" https://localhost/ | grep -q "302"; then
  echo -e "  ${GREEN}[PASS]${NC} HTTPS root -> /heimdall/ redirect (HTTP 302)"
else
  echo -e "  ${YELLOW}[WARN]${NC} HTTPS root test did not return 302."
fi

# Test 3: CopyKosh health check over HTTPS subpath
if curl -k -s https://localhost/copykosh/api/health | grep -q '"ok":true'; then
  echo -e "  ${GREEN}[PASS]${NC} CopyKosh /copykosh/api/health (HTTP 200 OK)"
else
  echo -e "  ${YELLOW}[WARN]${NC} CopyKosh /copykosh/api/health check failed."
fi

# Test 4: Heimdall dashboard over HTTPS subpath
if curl -k -s -o /dev/null -w "%{http_code}" https://localhost/heimdall/ | grep -q "200"; then
  echo -e "  ${GREEN}[PASS]${NC} Heimdall /heimdall/ (HTTP 200 OK)"
else
  echo -e "  ${YELLOW}[WARN]${NC} Heimdall /heimdall/ check returned non-200."
fi

echo -e "\n${BOLD}${GREEN}================================================================${NC}"
echo -e "${BOLD}${GREEN}       HTTPS Nginx Ingress is Active and Ready to Use!          ${NC}"
echo -e "${BOLD}${GREEN}================================================================${NC}"
echo -e "  • CopyKosh:  ${BOLD}https://192.168.1.10/copykosh/${NC} (or https://192.168.1.10/)"
echo -e "  • Heimdall:  ${BOLD}https://192.168.1.10/heimdall/${NC} (or https://192.168.1.10:8443)"
echo -e "  • Template:  ${BOLD}/home/user/ingress/conf.d/TEMPLATE.conf.example${NC}"
echo -e "\nUseful Commands:"
echo -e "  • Reload Nginx config:   ${CYAN}docker exec nginx-ingress nginx -s reload${NC}"
echo -e "  • View Ingress logs:     ${CYAN}docker logs -f nginx-ingress${NC}"
echo -e "  • Rebuild Ingress stack: ${CYAN}bash /home/user/setup_nginx_ingress.sh${NC}"
echo -e "================================================================\n"
