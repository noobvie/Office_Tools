# =============================================================================
# Office Tools — Backend service and TURN relay (coturn)
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# ─── Backend ──────────────────────────────────────────────────────────────────
# Write/update NOTIFY_EMAIL and NOTIFY_EMAIL_2 in existing .env
_update_notify_env() {
    local e1="${1:-}" e2="${2:-}"
    [[ ! -f "$BACKEND_DIR/.env" ]] && return 0
    for key_val in "NOTIFY_EMAIL=${e1}" "NOTIFY_EMAIL_2=${e2}"; do
        local key="${key_val%%=*}"
        local val="${key_val#*=}"
        if grep -q "^${key}=" "$BACKEND_DIR/.env" 2>/dev/null; then
            sed -i "s|^${key}=.*|${key}=${val}|" "$BACKEND_DIR/.env"
        else
            echo "${key}=${val}" >> "$BACKEND_DIR/.env"
        fi
    done
}

# ─── TURN relay (coturn) — File Drop WebRTC fallback ───────────────────────────
# Installs+configures coturn with the REST/`use-auth-secret` scheme so the API
# server can mint short-lived TURN credentials (see /api/tools/turn). Idempotent
# and non-fatal: on any failure it warns and returns 0 so the deploy continues —
# File Drop still works over direct P2P, just without the relay fallback.
setup_turn() {
    local domain="$1" secret="$2" ext_ip="${3:-}"
    section "TURN relay setup — coturn (File Drop fallback)"

    # On a cloud VPS with 1:1 NAT (public IP not on the interface), coturn must be
    # told the public↔private mapping or it advertises the private IP as the relay
    # candidate. Passed as <PUBLIC>/<PRIVATE> from _provision_turn only when they differ.
    local ext_line=""
    [[ -n "$ext_ip" ]] && ext_line="external-ip=${ext_ip}"

    # coturn reads a different config path per distro: Debian → /etc/turnserver.conf
    # (plus the /etc/default/coturn enable gate); EPEL on Rocky/Alma → /etc/coturn/
    # turnserver.conf. Writing to the wrong one would leave coturn running on
    # package defaults (no auth secret) — broken. Pick the path the package uses.
    local turn_conf="/etc/turnserver.conf"
    if [[ "$OS_FAMILY" == "debian" ]]; then
        DEBIAN_FRONTEND=noninteractive apt-get install -y coturn >/dev/null 2>&1 \
            || { warn "coturn install failed — File Drop will use direct P2P only"; return 0; }
        # Debian gates the daemon behind /etc/default/coturn
        if grep -q '^#*TURNSERVER_ENABLED=' /etc/default/coturn 2>/dev/null; then
            sed -i 's/^#*TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn
        else
            echo 'TURNSERVER_ENABLED=1' >> /etc/default/coturn
        fi
    else
        # coturn on Rocky/Alma comes from EPEL — install fails (non-fatal) if EPEL absent
        dnf install -y coturn >/dev/null 2>&1 || yum install -y coturn >/dev/null 2>&1 \
            || { warn "coturn install failed (EPEL enabled?) — File Drop will use direct P2P only"; return 0; }
        mkdir -p /etc/coturn
        turn_conf="/etc/coturn/turnserver.conf"
    fi

    # Plain turn: on 3478 (udp+tcp) only. We deliberately do NOT configure turns:
    # (TLS 5349): the frontend advertises only turn: URLs, the relayed media is
    # already end-to-end DTLS-encrypted, and pointing coturn at the root-only LE
    # privkey would make a non-root coturn (EL) fail to start for zero client gain.
    # turns: can be added later (needs a cert the coturn user can read).
    cat > "$turn_conf" << TURNEOF
# Office Tools — File Drop TURN relay (managed by deploy.sh)
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=${secret}
realm=${domain}
${ext_line}
no-cli
no-tcp-relay
no-multicast-peers
min-port=49152
max-port=65535
# Abuse limits, sized so File Drop never meets them in normal use. The backend mints the
# TURN username as the credential's expiry second, so one user-quota bucket is one page's
# credential (plus anyone who fetched in the same second). Each RTCPeerConnection holds
# up to 2 allocations (udp + tcp transport): user-quota=64 still allows ~30 peers on one
# page at once. total-quota=1200 bounds relay ports in use box-wide (range above = 16k).
# max-bps is BYTES per second per session: 12500000 = 100 Mbit/s, above typical home
# uplinks, so a relayed transfer is not slowed. stale-nonce makes nonces expire.
user-quota=64
total-quota=1200
max-bps=12500000
stale-nonce
# SSRF hardening — never relay to loopback/private/link-local/reserved ranges
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.0.0.0-192.0.0.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=198.18.0.0-198.19.255.255
denied-peer-ip=240.0.0.0-255.255.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff
TURNEOF
    # The config holds the auth secret, so keep it non-world-readable — but coturn
    # runs as a non-root user on EL (coturn) and may on Debian (turnserver), so a
    # 600 root:root file would be UNREADABLE to the daemon and it wouldn't start.
    # 640 root:<service-group> lets the daemon read it; falls back to root:root
    # (fine — Debian's unit runs as root) when no such group exists.
    chmod 640 "$turn_conf"
    for _grp in coturn turnserver; do
        if getent group "$_grp" >/dev/null 2>&1; then chown "root:$_grp" "$turn_conf"; break; fi
    done

    # Firewall: TURN signaling (3478 udp+tcp) + relay media range
    if command -v firewall-cmd &>/dev/null && systemctl is-active --quiet firewalld 2>/dev/null; then
        firewall-cmd --permanent --add-port=3478/udp --add-port=3478/tcp &>/dev/null
        firewall-cmd --permanent --add-port=49152-65535/udp &>/dev/null
        firewall-cmd --reload &>/dev/null
    fi
    if command -v ufw &>/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
        ufw allow 3478/udp >/dev/null 2>&1 || true
        ufw allow 3478/tcp >/dev/null 2>&1 || true
        ufw allow 49152:65535/udp >/dev/null 2>&1 || true
    fi

    systemctl enable coturn >/dev/null 2>&1 || true
    if systemctl restart coturn >/dev/null 2>&1; then
        success "coturn TURN relay running on :3478 (realm ${domain})"
    else
        warn "coturn failed to start — check: journalctl -u coturn (File Drop still works P2P)"
    fi
}

# Set KEY=VALUE in the backend .env — update in place or append. Value must not
# contain the sed delimiter (|); TURN URLs/secret/domain never do.
_set_env_kv() {
    local key="$1" val="$2" envf="$BACKEND_DIR/.env"
    if grep -q "^${key}=" "$envf" 2>/dev/null; then
        sed -i "s|^${key}=.*|${key}=${val}|" "$envf"
    else
        echo "${key}=${val}" >> "$envf"
    fi
}

# The IP a remote client actually sees (asks an external echo; falls back to the
# default-route source IP). TURN clients must reach this IP directly.
_detect_public_ip() {
    local ip="" url
    for url in "https://api.ipify.org" "https://ipv4.icanhazip.com" "https://ifconfig.me/ip"; do
        # || true: under `set -e`+pipefail a failed curl would otherwise abort the
        # loop before the fallback URLs are tried.
        ip=$(curl -4 -fsS --max-time 5 "$url" 2>/dev/null | tr -d '[:space:]') || true
        [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] && { echo "$ip"; return 0; }
    done
    ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \K[0-9.]+' | head -1 || true
}
# The IP actually bound on the interface (private on a NAT box, public otherwise).
_detect_local_ip() {
    ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \K[0-9.]+' | head -1 || true
}

# Idempotently ensure TURN settings exist in .env and coturn is provisioned.
# Safe on first-time setup AND every update (sync_backend): reuses an existing
# TURN_SECRET (never rotates a working one), then (re)configures coturn.
# No-op without a domain or an existing .env.
#
# TURN is advertised on the server's PUBLIC IP, not the site domain: a CDN/proxy
# in front of the domain (e.g. Cloudflare's orange cloud) only forwards 80/443, so
# UDP/TCP 3478 sent to the proxied hostname dies at the edge and never reaches
# coturn. The raw IP goes straight to the box. (Trade-off: the /api/tools/turn
# response then exposes the origin IP — unavoidable for TURN to function.)
_provision_turn() {
    local domain="$1" envf="$BACKEND_DIR/.env"
    if [[ -z "$domain" || ! -f "$envf" ]]; then return 0; fi

    local pub_ip local_ip host ext_ip=""
    pub_ip="$(_detect_public_ip)"  || true
    local_ip="$(_detect_local_ip)" || true
    if [[ -n "$pub_ip" ]]; then
        host="$pub_ip"
        # 1:1 NAT (cloud): interface holds a private IP ≠ the public IP → tell coturn.
        [[ -n "$local_ip" && "$local_ip" != "$pub_ip" ]] && ext_ip="${pub_ip}/${local_ip}"
    else
        warn "Could not detect public IP — TURN will use ${domain} (fails if behind a proxy/CDN)"
        host="$domain"
    fi

    local secret
    # || true: grep exits 1 (→ pipefail) when TURN_SECRET isn't in .env yet (fresh
    # box); without the guard `set -e` would abort the deploy on first-time setup.
    secret=$(grep -E '^TURN_SECRET=' "$envf" 2>/dev/null | head -1 | cut -d= -f2-) || true
    [[ -z "$secret" ]] && secret="$(openssl rand -hex 32)"
    _set_env_kv TURN_URLS   "turn:${host}:3478?transport=udp,turn:${host}:3478?transport=tcp"
    _set_env_kv TURN_SECRET "$secret"
    grep -q '^TURN_TTL=' "$envf" 2>/dev/null || echo 'TURN_TTL=3600' >> "$envf"
    chmod 600 "$envf"
    setup_turn "$domain" "$secret" "$ext_ip"
}

# The database directory: owned by the service user and closed to every other local account.
# tools.db holds the admin's password hash, the security log and full feedback addresses, and
# SQLite gives -wal/-shm the mode of the main file, so the directory is the one control that
# covers all three. nginx reads nothing here except finished YouTube files, through an
# internal-only location (lib/nginx.sh). Idempotent, called by every install and update.
_backend_ensure_data_dir() {
    local d=/opt/office-tools/data f rc=0
    local yd
    yd="$(backend_yt_data_dir)"
    mkdir -p "$d/uploads" || { warn "Could not create $d/uploads"; return 1; }
    # YouTube download cache (YT_DATA_DIR): finished files in files/, uploads in progress in
    # staging/. Written by the backend only; nginx reads files/ through the internal
    # /_ot_yt_files/ location when it runs as the same user (see _backend_yt_env).
    mkdir -p "$yd/files" "$yd/staging" || { warn "Could not create $yd/{files,staging}"; return 1; }
    chown -R www-data:www-data "$d" || { warn "Could not chown $d to www-data"; rc=1; }
    chown -R www-data:www-data "$yd" || { warn "Could not chown $yd to www-data"; rc=1; }
    chmod 750 "$d" || { warn "Could not chmod 750 $d — tools.db may be readable by other local users"; rc=1; }
    chmod 750 "$yd" "$yd/files" "$yd/staging" || { warn "Could not chmod 750 $yd"; rc=1; }
    for f in "$d"/tools.db "$d"/tools.db-wal "$d"/tools.db-shm; do
        if [[ -e "$f" ]]; then chmod 640 "$f" || { warn "Could not chmod 640 $f"; rc=1; }; fi
    done
    return "$rc"
}

# ─── YouTube downloads: backend settings ───────────────────────────────────────
# The default cache location. An operator value of YT_DATA_DIR in the backend .env wins.
OT_YT_DATA_DIR="/opt/office-tools/data/yt-cache"

# The cache directory in effect: YT_DATA_DIR from the backend .env, else the default. Also
# read by the nginx writer for the /_ot_yt_files/ alias, so only a plain absolute path is
# accepted (it lands in nginx config and in mkdir/chown).
backend_yt_data_dir() {
    local v
    v="$(_admin_env_value "$BACKEND_DIR/.env" YT_DATA_DIR)"
    if [[ -n "$v" && "$v" =~ ^/[A-Za-z0-9._/-]+$ && "$v" != *..* ]]; then
        printf '%s' "${v%/}"
    else
        if [[ -n "$v" ]]; then
            warn "YT_DATA_DIR='$v' in $BACKEND_DIR/.env is not a plain absolute path — using $OT_YT_DATA_DIR" >&2
        fi
        printf '%s' "$OT_YT_DATA_DIR"
    fi
}

# The user nginx's workers run as ('' when unknown), from the `user` directive.
_nginx_worker_user() {
    local u
    u=$(awk '$1 == "user" { gsub(/;/, "", $2); print $2; exit }' /etc/nginx/nginx.conf 2>/dev/null) || u=""
    printf '%s' "$u"
}

# Keys the YouTube queue needs in the backend .env, added only when absent. Finished files
# are handed to nginx with X-Accel-Redirect (sendfile, Range requests) only when nginx runs
# as www-data, the owner of the 0750 data directory; otherwise (RHEL's `nginx` user, which
# SELinux would block there as well) the prefix is left empty and the backend streams the
# file itself. Then mirrors YT_ENGINE_SECRET into yt-server's .env.
_backend_yt_env() {
    local envf="$BACKEND_DIR/.env" accel="/_ot_yt_files/"
    [[ -f "$envf" ]] || return 0
    if [[ "$(_nginx_worker_user)" != "www-data" ]]; then
        accel=""
    fi
    env_ensure "$envf" YT_DATA_DIR "$OT_YT_DATA_DIR" || warn "Could not add YT_DATA_DIR to $envf"
    env_ensure "$envf" YT_ACCEL_PREFIX "$accel"      || warn "Could not add YT_ACCEL_PREFIX to $envf"
    env_ensure "$envf" YT_SERVER_PORT 9000           || warn "Could not add YT_SERVER_PORT to $envf"
    chmod 600 "$envf" || warn "Could not chmod 600 $envf"
    yt_engine_secret_apply || warn "yt-server does not have the engine secret — run Option 6 → h"
    return 0
}

setup_backend_first() {
    local domain="$1"
    local notify_email="${2:-}"
    local notify_email2="${3:-}"

    section "Backend setup — API server"

    mkdir -p "$BACKEND_DIR"
    _backend_ensure_data_dir || warn "Data directory permissions incomplete — see the warning above"
    rsync -a "$REPO_DIR/backend/" "$BACKEND_DIR/"

    cat > "$BACKEND_DIR/.env" << ENVEOF
# Office Tools backend config
PORT=3001
# Loopback only: nginx is the sole client (proxy_pass http://127.0.0.1:3001), and the
# server trusts X-Real-IP only from a loopback peer.
HOST=127.0.0.1
NODE_ENV=production
CORS_ORIGINS=https://${domain}
NOTIFY_EMAIL=${notify_email}
NOTIFY_EMAIL_2=${notify_email2}
# Per-IP/min cap for the public port-check probe endpoints (default 600, clamp 10–2000).
# Raise for many miners behind one shared NAT/VPN (e.g. 1000); restart the service after.
PROBE_RATE_PER_MIN=600
ENVEOF
    chmod 600 "$BACKEND_DIR/.env"

    # TURN relay for File Drop — idempotent; the same helper runs on every
    # sync_backend so existing deployments get it on update, not just here.
    _provision_turn "$domain"

    cd "$BACKEND_DIR" && npm_install_prod && cd /
    success "Backend files ready at $BACKEND_DIR"

    # Admin server (lib/admin_service.sh): secrets in .env, state dir, UI, unit. The same
    # call runs on every sync_backend, so an update provisions what a fresh install does.
    admin_service_provision || warn "Admin server setup incomplete — re-run Option 5, or see the warnings above"
    # After the secrets exist: the YouTube keys, and the engine secret copied to yt-server.
    _backend_yt_env

    # Systemd service
    section "Creating systemd service"
    cat > /etc/systemd/system/office-tools-api.service << PAYEOF
[Unit]
Description=Office Tools — API Server
After=network.target
[Service]
Type=simple
User=www-data
Group=www-data
WorkingDirectory=${BACKEND_DIR}
ExecStart=/usr/bin/node office-tools-server.js
Environment=TZ=UTC
EnvironmentFile=${BACKEND_DIR}/.env
Restart=on-failure
RestartSec=5s
StandardOutput=journal
StandardError=journal
[Install]
WantedBy=multi-user.target
PAYEOF
    svc_write_hardening office-tools-api

    systemctl daemon-reload
    systemctl enable office-tools-api
    systemctl start office-tools-api || \
        warn "API server failed to start — check: journalctl -u office-tools-api"
    svc_verify_hardening office-tools-api
    nginx_toolstate_selftest || true

    success "Backend service enabled and started"
}

sync_backend() {
    section "Syncing backend files"
    rsync -a --exclude='.env' "$REPO_DIR/backend/" "$BACKEND_DIR/"
    cd "$BACKEND_DIR" && npm_install_prod && cd /
    # Installs whose .env predates these keys get them here; an operator-set value is kept.
    # Loopback bind: nginx is the sole client and X-Real-IP is trusted only from loopback.
    if [[ -f "$BACKEND_DIR/.env" ]]; then
        env_ensure "$BACKEND_DIR/.env" HOST 127.0.0.1 \
            || warn "Could not add HOST to $BACKEND_DIR/.env — the API keeps listening on all interfaces"
        env_ensure "$BACKEND_DIR/.env" NODE_ENV production \
            || warn "Could not add NODE_ENV to $BACKEND_DIR/.env"
    fi
    # Ensure SQLite data directory exists and is owned by the service user
    _backend_ensure_data_dir || warn "Data directory permissions incomplete — see the warning above"
    # Ensure the File Drop TURN relay is provisioned (idempotent). Runs here so
    # existing deployments pick up TURN on a normal update, before the restart
    # below so the API loads the freshly-seeded TURN_SECRET/TURN_URLS.
    _provision_turn "${DOMAIN:-}"
    # Before the API restart, so the API also starts with the admin-generated secrets.
    admin_service_provision || warn "Admin server setup incomplete — re-run Option 5, or see the warnings above"
    _backend_yt_env
    svc_write_hardening office-tools-api
    systemctl restart office-tools-api 2>/dev/null || true
    svc_verify_hardening office-tools-api
    nginx_toolstate_selftest || true
    success "Backend synced and service restarted"
}


