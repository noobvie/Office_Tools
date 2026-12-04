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
# login page to capture the operator's password. The tool-state markers and sitemap.xml are
# written by the admin server and `cli.js sync-tool-state` (both as the service user) and
# read by nginx, which runs as another user on RHEL, hence 0755 and 0644 files.
OT_ADMIN_UNIT="office-tools-admin"
OT_ADMIN_PORT=3002
OT_ADMIN_UI_DIR="/opt/office-tools/admin-ui"
OT_STATE_ROOT="/var/lib/office-tools"
OT_TOOLSTATE_DIR="${OT_STATE_ROOT}/toolstate"
OT_SVC_USER="www-data"
# Generated once, never rotated: REVIEW_SECRET keys the stored review/ban hashes (rotating
# it orphans every one), OT_INTERNAL_SECRET is the header nginx sends to the backend's
# internal renderer, ADMIN_SESSION_SECRET keys the stored session-id hashes, YT_SECRET keys
# the stored YouTube download-code hashes and the saved proxy's encryption (rotating it
# voids every code). YT_ENGINE_SECRET is the header the backend sends to yt-server; it may
# be rotated by hand, and the next deploy copies it into yt-server's .env
# (yt_engine_secret_sync in lib/youtube.sh).
OT_ADMIN_SECRET_KEYS=(ADMIN_SESSION_SECRET REVIEW_SECRET OT_INTERNAL_SECRET YT_SECRET YT_ENGINE_SECRET)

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
        --exclude='.*' --exclude='*.env' --exclude='*.sh' --exclude='*.json' \
        --exclude='*.md' --exclude='*.toml' --exclude='*.log' \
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
    # An operator who ran `systemctl disable` on the unit (and stopped it) meant it: the
    # unit is enabled and started only when it is new or still enabled.
    local keep_off=false state=""
    if [[ -f "/etc/systemd/system/${OT_ADMIN_UNIT}.service" ]]; then
        state="$(systemctl is-enabled "$OT_ADMIN_UNIT" 2>/dev/null)" || true
        if [[ "$state" == "disabled" ]] && ! systemctl is-active --quiet "$OT_ADMIN_UNIT" 2>/dev/null; then
            keep_off=true
        fi
    fi
    _admin_write_unit     || return 1
    svc_write_hardening "$OT_ADMIN_UNIT"
    systemctl daemon-reload || warn "systemctl daemon-reload failed"
    if [[ "$keep_off" == true ]]; then
        info "${OT_ADMIN_UNIT} is disabled — left off (turn it on with: systemctl enable --now ${OT_ADMIN_UNIT})"
    else
        if [[ "$state" != "disabled" ]]; then
            systemctl enable "$OT_ADMIN_UNIT" >/dev/null 2>&1 || warn "Could not enable ${OT_ADMIN_UNIT}"
        fi
        if ! systemctl restart "$OT_ADMIN_UNIT"; then
            warn "${OT_ADMIN_UNIT} failed to start — check: journalctl -u ${OT_ADMIN_UNIT} -n 30"
        fi
        svc_verify_hardening "$OT_ADMIN_UNIT"
    fi
    # The web root and the backend are already updated here (every option syncs the
    # frontend first), so draft tools are hidden before nginx serves the new pages.
    _admin_cli sync-tool-state \
        || warn "Tool-state markers not rebuilt — run Option 5 again (draft tools may be visible)"
    nginx_toolstate_apply_secret || warn "nginx does not have the tool-state secret yet — run Option 5 again"
    success "Admin server provisioned (127.0.0.1:${OT_ADMIN_PORT}, UI ${OT_ADMIN_UI_DIR})"
    return 0
}

# Called by sync_frontend BEFORE it copies the pulled site into the web root: writes the
# hidden marker of every draft tool in the pulled js/common.js, so a tool that is new in
# this release is never served as a working page while the rest of the deploy runs (the
# markers are only read by nginx once its tool-state hook exists; the renderer answers the
# hidden shell for a marked page its registry does not list yet). Additive: it removes
# nothing; admin_service_provision rebuilds the full set afterwards. Runs the pulled cli.js
# as the service user, which needs no database and no node_modules for this command.
admin_predeclare_drafts() {
    local cli="$REPO_DIR/backend/admin/cli.js" reg="$REPO_DIR/js/common.js"
    if [[ ! -f "$cli" || ! -f "$reg" ]]; then
        warn "Pulled repo has no admin cli.js or js/common.js — draft tools are not pre-marked"
        return 1
    fi
    command -v runuser >/dev/null 2>&1 || { warn "runuser not found (util-linux) — draft tools are not pre-marked"; return 1; }
    _admin_state_dirs || return 1
    ( cd "$REPO_DIR/backend" && runuser -u "$OT_SVC_USER" -- env OT_TOOLSTATE_DIR="$OT_TOOLSTATE_DIR" \
        /usr/bin/node admin/cli.js mark-drafts "$reg" ) \
        || { warn "Draft tool markers not written before the site copy — a new draft tool may be visible until the deploy ends"; return 1; }
    return 0
}

# ─── Break-glass CLI (backend/admin/cli.js) ─────────────────────────────────────
# Runs as the service user so the database and its -wal/-shm stay owned by it (a root-
# created -wal would lock both services out). Passwords go to the CLI on the terminal
# (stdin), never on its command line. TOOLS_DIR and OT_TOOLSTATE_DIR tell sync-tool-state
# where the deployed site and the marker directory are.
_admin_cli() {
    local db
    if [[ ! -f "$BACKEND_DIR/admin/cli.js" ]]; then
        warn "Admin server not installed — run Option 5 first."
        return 1
    fi
    command -v runuser >/dev/null 2>&1 || { warn "runuser not found (util-linux)"; return 1; }
    db="$(_admin_env_value "$BACKEND_DIR/.env" TOOLS_DB)"
    db="${db:-/opt/office-tools/data/tools.db}"
    ( cd "$BACKEND_DIR" && runuser -u "$OT_SVC_USER" -- env TOOLS_DB="$db" TOOLS_DIR="${WEB_ROOT}/tools" \
        OT_TOOLSTATE_DIR="$OT_TOOLSTATE_DIR" /usr/bin/node admin/cli.js "$@" )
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

# The gate checks the address the BROWSER reaches Cloudflare from, which is often not the
# SSH address (IPv6 in the browser, IPv4 over SSH; a VPN; another network). Cloudflare's
# /cdn-cgi/trace page, opened in that browser, shows it on its ip= line.
_admin_allow_cidr() {
    local cidr _a host="${DOMAIN:-<your domain>}"
    echo -e "  ${DIM}Your browser's address: open https://${host}/cdn-cgi/trace in it and copy the ip= value.${RESET}"
    echo -ne "  Address or CIDR to allow (e.g. 203.0.113.7 or 2001:db8::/64, Enter or 0 to skip): "; read -r cidr
    [[ -z "$cidr" || "$cidr" == "0" ]] && return 0
    if [[ "$cidr" == *:* && "$cidr" != */* ]]; then
        echo -ne "  That is an IPv6 address. Allow its whole /64 (the address inside it changes)? [Y/n]: "; read -r _a
        [[ "${_a,,}" == "n" ]] || cidr="${cidr}/64"
    fi
    _admin_cli allow-ip "$cidr" || warn "Not added."
    return 0
}

# Asks for one address of one family and allows it. $1 = 4|6, $2 = where the operator reads
# it, $3 = default (the SSH address when it is of this family). An IPv6 address becomes its
# /64: one subscriber holds the whole /64 and the address inside it changes.
_admin_allow_family() {
    local fam="$1" where="$2" def="$3" ip _p
    _p="  IPv${fam} address"
    [[ -n "$where" ]] && _p+=" ${DIM}(open ${where})${RESET}"
    [[ -n "$def" ]] && _p+=" [Enter = ${def}]"
    echo -ne "${_p}, - to skip: "; read -r ip
    [[ -z "$ip" ]] && ip="$def"
    [[ -z "$ip" || "$ip" == "-" || "$ip" == "0" ]] && { info "IPv${fam}: skipped"; return 0; }
    if [[ "$fam" == 6 ]]; then
        [[ "$ip" == *:* ]] || { warn "Not an IPv6 address: $ip"; return 0; }
        [[ "$ip" == */* ]] || ip="${ip}/64"
    else
        [[ "$ip" =~ ^[0-9.]+(/[0-9]+)?$ ]] || { warn "Not an IPv4 address: $ip"; return 0; }
    fi
    _admin_cli allow-ip "$ip" || warn "IPv${fam} not added."
    return 0
}

# Allows the operator's IPv4 AND IPv6 address. A dual-stack browser reaches the site over
# either family and switches between them, so one family alone locks the operator out at
# random. The server sees only the SSH address; ip4.<apex> / ip6.<apex> (Option 2's
# IP-echo hosts, one family each) show the browser both.
_admin_allow_my_addresses() {
    local ssh v4="" v6="" w4="" w6="" apex
    ssh="$(_admin_ssh_client_ip)"
    if [[ "$ssh" == *:* ]]; then v6="$ssh"; elif [[ -n "$ssh" ]]; then v4="$ssh"; fi
    if [[ -n "${DOMAIN:-}" && -e "$(_ipecho_conf_path)" ]]; then
        apex="$(_ipecho_apex "$DOMAIN")"
        w4="https://ip4.${apex}"; w6="https://ip6.${apex}"
    elif [[ -n "${DOMAIN:-}" ]]; then
        w4="https://${DOMAIN}/cdn-cgi/trace (ip=)"; w6="$w4"
    fi
    echo -e "  Allow ${BOLD}both${RESET} your addresses: the browser can use either one."
    [[ -n "$ssh" ]] && echo -e "  ${DIM}This SSH session comes from ${ssh}.${RESET}"
    _admin_allow_family 4 "$w4" "$v4"
    _admin_allow_family 6 "$w6" "$v6"
    return 0
}

# Turns the admin unit on (enable + start) or off (disable + stop) and says which.
admin_service_set_enabled() {
    local want="$1"
    [[ -f "/etc/systemd/system/${OT_ADMIN_UNIT}.service" ]] || { warn "${OT_ADMIN_UNIT} is not installed — run Option 5"; return 1; }
    if [[ "$want" == on ]]; then
        systemctl enable --now "$OT_ADMIN_UNIT" >/dev/null 2>&1 \
            || { warn "${OT_ADMIN_UNIT} did not start — check: journalctl -u ${OT_ADMIN_UNIT} -n 30"; return 1; }
        success "Web admin on"
    else
        systemctl disable --now "$OT_ADMIN_UNIT" >/dev/null 2>&1 \
            || { warn "Could not turn ${OT_ADMIN_UNIT} off"; return 1; }
        info "Web admin off. /admin/ answers 404. Turn it on later with Option 2, or: systemctl enable --now ${OT_ADMIN_UNIT}"
    fi
    return 0
}

# After an install or update (outside its log), with a person at the terminal: make sure the
# operator can actually get in. It offers the password when none is set and the allow list
# when it is empty, and it says why when it cannot do either.
admin_first_run_prompt() {
    local _a
    [[ -t 0 ]] || return 0
    if [[ ! -f "$BACKEND_DIR/admin/cli.js" ]]; then
        warn "Web admin not installed: $BACKEND_DIR/admin/cli.js is missing."
        echo -e "  ${DIM}Run Option 5 on a branch that has the admin (twice when deploy.sh or lib/ changed).${RESET}"
        return 0
    fi
    if ! systemctl is-active --quiet "$OT_ADMIN_UNIT" 2>/dev/null; then
        info "Web admin is off — skipping its setup."
        return 0
    fi
    local need_pw=false need_ip=false
    _admin_cli has-password >/dev/null 2>&1 || need_pw=true
    _admin_cli has-gate     >/dev/null 2>&1 || need_ip=true
    [[ "$need_pw" == true || "$need_ip" == true ]] || return 0
    section "Web admin — setup"
    if [[ "$need_pw" == true ]]; then
        echo -e "  No admin password is set, so ${BOLD}/admin/${RESET} stays closed."
        echo -e "  ${DIM}At least 16 characters; typed twice, not shown.${RESET}"
        echo -ne "  Set it now? [Y/n]: "; read -r _a
        if [[ "${_a,,}" == "n" ]]; then
            info "Later: Option 6 → k (Web admin)."
            return 0
        fi
        _admin_cli set-password || { warn "Password not set — try again from Option 6 → k."; return 0; }
    fi
    if [[ "$need_ip" == true ]]; then
        echo -e "  No address is allowed yet: ${BOLD}/admin/${RESET} answers 404 to everyone, you included."
    else
        echo -e "  ${DIM}Allowed networks are already set; add more below if you like.${RESET}"
    fi
    _admin_allow_my_addresses
    return 0
}

# Admin lines for the end-of-option summary: where it is and whether you can get in.
admin_summary_lines() {
    local domain="$1" st pw gt
    if [[ ! -f "$BACKEND_DIR/admin/cli.js" ]]; then
        echo -e "  ${BOLD}Web admin:${RESET}      ${YELLOW}not installed${RESET} ${DIM}(Option 5 on a branch that has the admin)${RESET}"
        return 0
    fi
    echo -e "  ${BOLD}Web admin:${RESET}      https://${domain}/admin/"
    if systemctl is-active --quiet "$OT_ADMIN_UNIT" 2>/dev/null; then st="${GREEN}on${RESET}"; else st="${YELLOW}off${RESET}"; fi
    if _admin_cli has-password >/dev/null 2>&1; then pw="set"; else pw="${YELLOW}NOT SET${RESET}"; fi
    if _admin_cli has-gate >/dev/null 2>&1; then
        # Which families the CIDR list covers: a browser on the missing one gets the 404.
        local cidrs n4=0 n6=0 c
        cidrs="$(_admin_cli show-gate 2>/dev/null | sed -n 's/^Allowed CIDRs *: //p')" || cidrs=""
        [[ "$cidrs" == "(none)" ]] && cidrs=""
        for c in ${cidrs//,/ }; do
            if [[ "$c" == *:* ]]; then n6=$((n6 + 1)); else n4=$((n4 + 1)); fi
        done
        gt="IPv4 ${n4} · IPv6 ${n6}"
        (( n4 > 0 && n6 > 0 )) || gt+=" ${YELLOW}(one family missing — Option 6 → k → 3)${RESET}"
    else
        gt="${YELLOW}EMPTY — 404 for everyone${RESET}"
    fi
    echo -e "                  service ${st} · password ${pw} · allowed networks ${gt}"
    if [[ -n "${NGINX_CONF_PATH:-}" ]] && ! grep -q "office-tools/admin.conf" "$NGINX_CONF_PATH" 2>/dev/null; then
        echo -e "                  ${YELLOW}nginx vhost has no admin route — run Option 5${RESET}"
    fi
    echo -e "                  ${DIM}A login page means you are in; a 404 means this browser's address is not allowed (Option 6 → k → 3).${RESET}"
    return 0
}

# One tool back to live through the CLI (audited as the CLI), with the Cloudflare purge left to
# the operator: the CLI has no token. The id is checked against the same pattern the CLI uses.
_admin_set_tool_live() {
    local id
    echo -ne "  Tool id to set live (e.g. word-counter, 0 to cancel): "; read -r id
    [[ -z "$id" || "$id" == "0" ]] && return 0
    if [[ ! "$id" =~ ^[a-z0-9-]+$ ]]; then
        warn "Tool ids are lowercase letters, digits and dashes."
        return 0
    fi
    _admin_cli set-state "$id" live || warn "Not changed."
    return 0
}

# ─── Option 6 → k: Web admin (break-glass) ──────────────────────────────────────
admin_service_menu() {
    local _sub
    while true; do
        section "Web Admin — break-glass"
        echo -e "    ${BOLD}1)${RESET}  Set admin password     ${DIM}typed twice, not shown · ends every admin session${RESET}"
        echo -e "    ${BOLD}2)${RESET}  Unlock the login       ${DIM}clear lockouts, including the global soft lock${RESET}"
        echo -e "    ${BOLD}3)${RESET}  Allow my addresses     ${DIM}IPv4 + IPv6 (SSH address pre-filled; a listed address is exempt from the global lock)${RESET}"
        echo -e "    ${BOLD}4)${RESET}  Allow an address/CIDR  ${DIM}typed in${RESET}"
        echo -e "    ${BOLD}5)${RESET}  Show gate & status     ${DIM}allowed networks · countries · locks · sessions${RESET}"
        echo -e "    ${BOLD}6)${RESET}  Restart admin server"
        echo -e "    ${BOLD}7)${RESET}  Reset login bot check  ${DIM}back to PoW at the default difficulty (Turnstile outage, PoW too hard)${RESET}"
        echo -e "    ${BOLD}8)${RESET}  Set a tool live        ${DIM}break-glass when the admin is down: one tool back to live, audited as the CLI${RESET}"
        echo -e "    ${BOLD}9)${RESET}  Rebuild tool markers   ${DIM}rewrite the tool-state markers and sitemap from the database${RESET}"
        echo -e "    ${BOLD}0)${RESET}  Back"
        echo ""
        echo -ne "  Choose [0-9]: "; read -r _sub
        echo ""
        case "$_sub" in
            1) _admin_cli set-password || warn "Password not changed." ;;
            2) _admin_cli unlock       || warn "Unlock failed." ;;
            3) _admin_allow_my_addresses ;;
            4) _admin_allow_cidr ;;
            5) _admin_cli show-gate    || warn "Could not read the admin settings." ;;
            6) systemctl restart "$OT_ADMIN_UNIT" \
                   && success "${OT_ADMIN_UNIT} restarted" \
                   || warn "Restart failed — check: journalctl -u ${OT_ADMIN_UNIT} -n 30" ;;
            7) _admin_cli reset-bot    || warn "Reset failed." ;;
            8) _admin_set_tool_live ;;
            9) _admin_cli sync-tool-state || warn "Markers not rebuilt." ;;
            0) return 0 ;;
            *) warn "Invalid: $_sub"; continue ;;
        esac
        press_enter
    done
}
