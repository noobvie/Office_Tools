# =============================================================================
# Office Tools — Web admin server: unit, secrets, state dir, admin UI, break-glass menu
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# ─── Paths ─────────────────────────────────────────────────────────────────────
# The admin server (backend/admin/server.js) listens on 127.0.0.1:3002 only; nginx serves
# it under /admin/ and /tools-admin-api/ (admin.conf, lib/nginx.sh).
#
# The admin UI lives OUTSIDE the web root on purpose: `location /` can never serve it
# without the gate, and it is root-owned, so a compromised service user cannot rewrite the
# login page to capture the operator's password. The tool-state markers are written by
# the admin server (service user) and only stat'ed by nginx, hence 0755.
OT_ADMIN_UNIT="office-tools-admin"
OT_ADMIN_PORT=3002
OT_ADMIN_UI_DIR="/opt/office-tools/admin-ui"
OT_STATE_ROOT="/var/lib/office-tools"
OT_TOOLSTATE_DIR="${OT_STATE_ROOT}/toolstate"
OT_SVC_USER="www-data"
# Generated once, never rotated: REVIEW_SECRET keys the stored review/ban hashes (rotating
# it orphans every one), OT_INTERNAL_SECRET is the header nginx sends to the backend's
# internal renderer, ADMIN_SESSION_SECRET keys the stored session-id hashes.
OT_ADMIN_SECRET_KEYS=(ADMIN_SESSION_SECRET REVIEW_SECRET OT_INTERNAL_SECRET)

# Value of the last KEY= line in an env file ('' when absent).
_admin_env_value() {
    local file="$1" key="$2" line
    line=$(grep -E "^[[:space:]]*${key}=" "$file" 2>/dev/null | tail -n1) || true
    printf '%s' "${line#*=}"
}

# ─── Provisioning (fresh install and every update) ──────────────────────────────
# Adds each missing secret to the backend .env with env_ensure. A key that is present with
# an empty value is treated as missing (an empty secret is not an operator's choice);
# any non-empty value is kept as it is.
_admin_ensure_secrets() {
    local envf="$BACKEND_DIR/.env" key cur val
    [[ -f "$envf" ]] || { warn "$envf not found — admin secrets not generated"; return 1; }
    for key in "${OT_ADMIN_SECRET_KEYS[@]}"; do
        cur="$(_admin_env_value "$envf" "$key")"
        if [[ -n "$cur" ]]; then
            (( ${#cur} >= 32 )) || warn "$key in $envf is shorter than 32 characters — kept; the admin server needs at least 32"
            continue
        fi
        if grep -qE "^[[:space:]]*${key}=" "$envf"; then
            sed -i "/^[[:space:]]*${key}=/d" "$envf" \
                || { warn "Could not remove the empty $key line from $envf"; return 1; }
        fi
        val="$(openssl rand -hex 32)" || val=""
        [[ ${#val} -eq 64 ]] || { warn "openssl rand failed — $key not generated"; return 1; }
        env_ensure "$envf" "$key" "$val" || { warn "Could not add $key to $envf"; return 1; }
        info "Generated $key in $envf"
    done
    env_ensure "$envf" ADMIN_PORT "$OT_ADMIN_PORT" || { warn "Could not add ADMIN_PORT to $envf"; return 1; }
    chmod 600 "$envf" || { warn "Could not chmod 600 $envf"; return 1; }
    return 0
}

_admin_state_dirs() {
    mkdir -p "$OT_TOOLSTATE_DIR" || { warn "Could not create $OT_TOOLSTATE_DIR"; return 1; }
    chmod 755 "$OT_STATE_ROOT" "$OT_TOOLSTATE_DIR" || { warn "Could not chmod $OT_TOOLSTATE_DIR"; return 1; }
    chown "${OT_SVC_USER}:${OT_SVC_USER}" "$OT_TOOLSTATE_DIR" \
        || { warn "Could not chown $OT_TOOLSTATE_DIR to $OT_SVC_USER"; return 1; }
    if [[ "$OS_FAMILY" == "rhel" ]]; then
        # nginx (httpd_t) must be able to stat the markers.
        chcon -R -t httpd_sys_content_t "$OT_STATE_ROOT" 2>/dev/null || true
    fi
    return 0
}

_admin_sync_ui() {
    if [[ ! -d "$REPO_DIR/admin" ]]; then
        warn "$REPO_DIR/admin not found — the admin UI is not deployed"
        return 0
    fi
    mkdir -p "$OT_ADMIN_UI_DIR" || { warn "Could not create $OT_ADMIN_UI_DIR"; return 1; }
    rsync -a --delete --delete-excluded \
        --exclude='.*' --exclude='*.md' --exclude='*.sh' --exclude='*.json' \
        "$REPO_DIR/admin/" "$OT_ADMIN_UI_DIR/" \
        || { warn "Could not sync the admin UI to $OT_ADMIN_UI_DIR"; return 1; }
    chown -R root:root "$OT_ADMIN_UI_DIR" || { warn "Could not chown $OT_ADMIN_UI_DIR"; return 1; }
    find "$OT_ADMIN_UI_DIR" -type d -exec chmod 755 {} + \
        || { warn "Could not set directory modes in $OT_ADMIN_UI_DIR"; return 1; }
    find "$OT_ADMIN_UI_DIR" -type f -exec chmod 644 {} + \
        || { warn "Could not set file modes in $OT_ADMIN_UI_DIR"; return 1; }
    if [[ "$OS_FAMILY" == "rhel" ]]; then
        chcon -R -t httpd_sys_content_t "$OT_ADMIN_UI_DIR" 2>/dev/null || true
    fi
    return 0
}

# Same user, working directory and environment file as office-tools-api; the sandbox is
# the drop-in from lib/systemd.sh.
_admin_unit_body() {
    cat << ADMUNITEOF
[Unit]
Description=Office Tools — Admin Server (127.0.0.1:${OT_ADMIN_PORT})
After=network.target
[Service]
Type=simple
User=${OT_SVC_USER}
Group=${OT_SVC_USER}
WorkingDirectory=${BACKEND_DIR}
ExecStart=/usr/bin/node admin/server.js
Environment=TZ=UTC
Environment=ADMIN_STATIC_DIR=${OT_ADMIN_UI_DIR}
EnvironmentFile=${BACKEND_DIR}/.env
Restart=on-failure
RestartSec=5s
StandardOutput=journal
StandardError=journal
[Install]
WantedBy=multi-user.target
ADMUNITEOF
}

_admin_write_unit() {
    local unit="/etc/systemd/system/${OT_ADMIN_UNIT}.service"
    local tmp="${unit}.new"
    if ! _admin_unit_body > "$tmp"; then
        rm -f "$tmp"; warn "Could not write $tmp"; return 1
    fi
    if ! mv -f "$tmp" "$unit"; then
        rm -f "$tmp"; warn "Could not install $unit"; return 1
    fi
    return 0
}

# Everything the admin needs, idempotent: called by setup_backend_first (fresh install) and
# sync_backend (Options 1, 2, 3 and 5), after the backend files and node_modules are in
# place. Returns 1 on a failed step; callers warn and carry on with the rest of the deploy.
admin_service_provision() {
    section "Admin server — ${OT_ADMIN_UNIT}"
    if [[ ! -f "$BACKEND_DIR/admin/server.js" ]]; then
        warn "$BACKEND_DIR/admin/server.js not found — admin server skipped"
        return 0
    fi
    _admin_ensure_secrets || return 1
    _admin_state_dirs     || return 1
    _admin_sync_ui        || return 1
    _admin_write_unit     || return 1
    svc_write_hardening "$OT_ADMIN_UNIT"
    systemctl daemon-reload || warn "systemctl daemon-reload failed"
    systemctl enable "$OT_ADMIN_UNIT" >/dev/null 2>&1 || warn "Could not enable ${OT_ADMIN_UNIT}"
    if ! systemctl restart "$OT_ADMIN_UNIT"; then
        warn "${OT_ADMIN_UNIT} failed to start — check: journalctl -u ${OT_ADMIN_UNIT} -n 30"
    fi
    svc_verify_hardening "$OT_ADMIN_UNIT"
    success "Admin server provisioned (127.0.0.1:${OT_ADMIN_PORT}, UI ${OT_ADMIN_UI_DIR})"
    return 0
}

# ─── Break-glass CLI (backend/admin/cli.js) ─────────────────────────────────────
# Runs as the service user so the database and its -wal/-shm stay owned by it (a root-
# created -wal would lock both services out). Passwords go to the CLI on the terminal
# (stdin), never on its command line.
_admin_cli() {
    local db
    if [[ ! -f "$BACKEND_DIR/admin/cli.js" ]]; then
        warn "Admin server not installed — run Option 5 first."
        return 1
    fi
    command -v runuser >/dev/null 2>&1 || { warn "runuser not found (util-linux)"; return 1; }
    db="$(_admin_env_value "$BACKEND_DIR/.env" TOOLS_DB)"
    db="${db:-/opt/office-tools/data/tools.db}"
    ( cd "$BACKEND_DIR" && runuser -u "$OT_SVC_USER" -- env TOOLS_DB="$db" /usr/bin/node admin/cli.js "$@" )
}

# The address this SSH session comes from ('' when unknown). sudo usually drops SSH_CLIENT,
# so `who -m` (the login record of this terminal) is the fallback.
_admin_ssh_client_ip() {
    local ip="${SSH_CLIENT%% *}"
    [[ -n "$ip" ]] || ip="${SSH_CONNECTION%% *}"
    if [[ -z "$ip" ]]; then
        ip=$(who -m 2>/dev/null | sed -n 's/.*(\([0-9A-Fa-f:.]*\)).*/\1/p' | head -n1) || ip=""
    fi
    [[ "$ip" =~ ^::ffff:[0-9.]+$ ]] && ip="${ip#::ffff:}"
    printf '%s' "$ip"
}

_admin_allow_my_ip() {
    local ip cidr _a
    ip="$(_admin_ssh_client_ip)"
    if [[ -z "$ip" ]]; then
        warn "Could not tell which address this SSH session comes from — use 'Allow an address / CIDR'."
        return 0
    fi
    cidr="$ip"
    if [[ "$ip" == *:* ]]; then
        # One IPv6 subscriber usually holds a whole /64 and the address inside it changes.
        echo -ne "  Your address is IPv6 (${ip}). Allow its whole /64? [Y/n]: "; read -r _a
        [[ "${_a,,}" == "n" ]] || cidr="${ip}/64"
    fi
    echo -e "  Will allow: ${BOLD}${cidr}${RESET}"
    ask_proceed "Add it to the admin's allowed networks" || return 0
    _admin_cli allow-ip "$cidr" || warn "Not added."
    return 0
}

_admin_allow_cidr() {
    local cidr
    echo -ne "  Address or CIDR to allow (e.g. 203.0.113.7 or 2001:db8::/64, 0 to cancel): "; read -r cidr
    [[ -z "$cidr" || "$cidr" == "0" ]] && return 0
    _admin_cli allow-ip "$cidr" || warn "Not added."
    return 0
}

# After an install or update (outside its log): when no admin password is set yet and a
# person is at the terminal, offer to set it and to allow this SSH address.
admin_first_run_prompt() {
    local _a
    [[ -t 0 ]] || return 0
    [[ -f "$BACKEND_DIR/admin/cli.js" ]] || return 0
    if _admin_cli has-password >/dev/null 2>&1; then return 0; fi
    section "Web admin — first run"
    echo -e "  No admin password is set, so ${BOLD}/admin/${RESET} stays closed."
    echo -e "  ${DIM}At least 16 characters; typed twice, not shown.${RESET}"
    echo -ne "  Set it now? [Y/n]: "; read -r _a
    if [[ "${_a,,}" == "n" ]]; then
        info "Later: Option 6 → k (Web admin)."
        return 0
    fi
    _admin_cli set-password || { warn "Password not set — try again from Option 6 → k."; return 0; }
    _admin_allow_my_ip
    return 0
}

# ─── Option 6 → k: Web admin (break-glass) ──────────────────────────────────────
admin_service_menu() {
    local _sub
    while true; do
        section "Web Admin — break-glass"
        echo -e "    ${BOLD}1)${RESET}  Set admin password     ${DIM}typed twice, not shown · ends every admin session${RESET}"
        echo -e "    ${BOLD}2)${RESET}  Unlock the login       ${DIM}clear lockouts, including the global soft lock${RESET}"
        echo -e "    ${BOLD}3)${RESET}  Allow my SSH address   ${DIM}add it to the admin's allowed networks${RESET}"
        echo -e "    ${BOLD}4)${RESET}  Allow an address/CIDR  ${DIM}typed in${RESET}"
        echo -e "    ${BOLD}5)${RESET}  Show gate & status     ${DIM}allowed networks · countries · locks · sessions${RESET}"
        echo -e "    ${BOLD}6)${RESET}  Restart admin server"
        echo -e "    ${BOLD}0)${RESET}  Back"
        echo ""
        echo -ne "  Choose [0-6]: "; read -r _sub
        echo ""
        case "$_sub" in
            1) _admin_cli set-password || warn "Password not changed." ;;
            2) _admin_cli unlock       || warn "Unlock failed." ;;
            3) _admin_allow_my_ip ;;
            4) _admin_allow_cidr ;;
            5) _admin_cli show-gate    || warn "Could not read the admin settings." ;;
            6) systemctl restart "$OT_ADMIN_UNIT" \
                   && success "${OT_ADMIN_UNIT} restarted" \
                   || warn "Restart failed — check: journalctl -u ${OT_ADMIN_UNIT} -n 30" ;;
            0) return 0 ;;
            *) warn "Invalid: $_sub"; continue ;;
        esac
        press_enter
    done
}
