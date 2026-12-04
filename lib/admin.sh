# =============================================================================
# Office Tools — Menu option 6 — admin tasks
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# ─── Option 6: Admin Tasks ────────────────────────────────────────────────────
opt_6_admin_tasks() {
    while true; do
        show_banner
        load_conf
        section "Option 6 — Admin Tasks"

        echo -e "    ${BOLD}a)${RESET}  Service Status       ${DIM}detailed status for all services${RESET}"
        echo -e "    ${BOLD}b)${RESET}  Restart All Services ${DIM}nginx · api · admin · pot-provider · yt-server${RESET}"
        echo -e "    ${BOLD}c)${RESET}  URLs & Ports         ${DIM}list all tool URLs, APIs, and listening ports${RESET}"
        echo -e "    ${BOLD}d)${RESET}  Backup Database      ${DIM}back up SQLite DB → /opt/office-tools/backups/${RESET}"
        echo -e "    ${BOLD}e)${RESET}  Restore Database     ${DIM}restore from a previous backup${RESET}"
        echo -e "    ${BOLD}f)${RESET}  Clean Old Logs       ${DIM}delete deploy logs older than 30 days${RESET}"
        echo -e "    ${BOLD}g)${RESET}  Purge Temp Files     ${DIM}file-share uploads${RESET}"
        echo -e "    ${BOLD}h)${RESET}  Update yt-server     ${DIM}VPS download engine + yt-dlp + PO-token provider, with the page, backend and nginx it needs${RESET}"
        echo -e "    ${BOLD}i)${RESET}  Feedback emails      ${DIM}set / update notification email addresses${RESET}"
        echo -e "    ${BOLD}k)${RESET}  Web admin            ${DIM}break-glass: password · unlock · allow my IP · gate status${RESET}"
        echo -e "    ${BOLD}l)${RESET}  Cloudflare origin lock ${DIM}Authenticated Origin Pulls: upload · verify · enforce · break-glass${RESET}"
        echo -e "    ${BOLD}m)${RESET}  Offline library      ${DIM}publish uploads · list · remove · download host${RESET}"
        echo -e "    ${BOLD}n)${RESET}  YouTube downloads    ${DIM}on/off · engine (home worker or this VPS)${RESET}"
        echo -e "  ${DIM}  ──────────────────────────────────────────────${RESET}"
        echo -e "    ${BOLD}0)${RESET}  Back"
        echo ""
        echo -ne "  Choose [a-n / 0]: "; read -r _sub
        echo ""

        case "${_sub,,}" in
            a)  _admin_service_status   || true ;;
            b)  _admin_restart_all      || true ;;
            c)  _admin_list_urls        || true ;;
            d)  _admin_backup_db        || true ;;
            e)  _admin_restore_db       || true ;;
            f)  _admin_clean_logs       || true ;;
            g)  _admin_purge_temp       || true ;;
            h)  _admin_update_yt_server  || true ;;
            i)  _admin_feedback_email   || true ;;
            j)  _admin_yt_cookies_retired || true ;;
            k)  admin_service_menu       || true ;;
            l)  origin_pull_menu         || true ;;
            m)  library_menu || true     ;;
            n)  _admin_yt_download_switch || true ;;
            0)  return 0                ;;
            *)  warn "Invalid: $_sub"   ;;
        esac
    done
}

_admin_service_status() {
    section "Service Status"
    local svcs=("nginx" "office-tools-api" "office-tools-admin" "office-tools-cobalt" "office-tools-pot")
    for svc in "${svcs[@]}"; do
        if ! systemctl list-unit-files "${svc}.service" &>/dev/null 2>&1 \
           || ! systemctl list-unit-files "${svc}.service" 2>/dev/null | grep -q "^${svc}"; then
            echo -e "  ${DIM}○ %-22s not installed${RESET}" "$svc"
            continue
        fi
        if systemctl is-active --quiet "$svc" 2>/dev/null; then
            local uptime mem pid
            pid=$(systemctl show -p MainPID --value "$svc" 2>/dev/null || echo "")
            uptime=$(systemctl show -p ActiveEnterTimestamp --value "$svc" 2>/dev/null \
                     | sed 's/ [A-Z]*$//' || echo "")
            mem=""
            if [[ -n "$pid" ]] && [[ "$pid" != "0" ]]; then
                mem=$(ps -o rss= -p "$pid" 2>/dev/null | awk '{printf "%.1f MB", $1/1024}')
            fi
            printf "  ${GREEN}●${RESET} %-22s ${GREEN}running${RESET}" "$svc"
            [[ -n "$uptime" ]] && printf "  since %s" "$uptime"
            [[ -n "$mem"    ]] && printf "  |  mem: %s" "$mem"
            echo ""
        else
            local reason
            reason=$(systemctl show -p ActiveState --value "$svc" 2>/dev/null || echo "stopped")
            printf "  ${YELLOW}●${RESET} %-22s ${YELLOW}%s${RESET}\n" "$svc" "$reason"
            local last_err
            last_err=$(journalctl -u "$svc" -n 3 --no-pager --output=cat 2>/dev/null | tail -1)
            [[ -n "$last_err" ]] && echo -e "    ${DIM}Last log: ${last_err}${RESET}"
        fi
    done
    echo ""

    # Port listener table
    echo -e "  ${BOLD}Listening ports:${RESET}"
    echo -e "  ────────────────────────────────────────"
    for port_svc in "80:nginx (HTTP)" "443:nginx (HTTPS)" "3001:api-server" "3002:admin-server" "9000:yt-server (VPS download engine, loopback)" "${POT_PORT}:PO-token provider (bgutil)"; do
        local port="${port_svc%%:*}" label="${port_svc#*:}"
        if ss -tlnp 2>/dev/null | grep -q ":${port}\b"; then
            echo -e "  ${GREEN}●${RESET} :${port}  ${label}"
        else
            echo -e "  ${DIM}○ :${port}  ${label} (not listening)${RESET}"
        fi
    done
    echo ""
    press_enter
}

_admin_restart_all() {
    section "Restarting All Services"
    local svcs=("nginx" "office-tools-api" "office-tools-admin" "office-tools-pot" "office-tools-cobalt")
    local any=false
    for svc in "${svcs[@]}"; do
        if systemctl list-unit-files "${svc}.service" 2>/dev/null | grep -q "^${svc}"; then
            any=true
            echo -ne "  Restarting ${svc}… "
            if systemctl restart "$svc" 2>/dev/null; then
                echo -e "${GREEN}OK${RESET}"
            else
                echo -e "${YELLOW}FAILED${RESET}"
                warn "Check: journalctl -u $svc -n 20"
            fi
        fi
    done
    $any || warn "No managed services found — run Option 1 to install first."
    echo ""
    press_enter
}

_admin_list_urls() {
    load_conf
    section "URLs, APIs & Ports"

    if [[ -z "$DOMAIN" ]]; then
        warn "No domain configured yet — run Option 2 first."
        echo -e "  ${DIM}Services are running locally:${RESET}"
    fi

    local base="https://${DOMAIN:-<your-domain>}"

    echo -e "  ${BOLD}Frontend (nginx → $WEB_ROOT)${RESET}"
    echo -e "  ${CYAN}·${RESET} Main site      : ${base}/"
    echo -e "  ${CYAN}·${RESET} All tools      : ${base}/tools/"
    echo ""

    echo -e "  ${BOLD}Reverse-proxy routes (nginx)${RESET}"
    echo -e "  ${CYAN}·${RESET} API             : ${base}/tools-api/          → 127.0.0.1:3001"
    echo -e "  ${CYAN}·${RESET} Web admin       : ${base}/admin/  +  /tools-admin-api/  → 127.0.0.1:3002  ${DIM}(gated; 404 elsewhere)${RESET}"
    echo -e "  ${CYAN}·${RESET} YT Download API : ${base}/yt-api/             → 127.0.0.1:3001/api/yt/  ${DIM}(backend queue)${RESET}"
    echo ""

    echo -e "  ${BOLD}Internal services${RESET}"
    echo -e "  ${DIM}·${RESET} nginx           : :80 (HTTP) / :443 (HTTPS)"
    echo -e "  ${DIM}·${RESET} api server      : 127.0.0.1:3001"
    echo -e "  ${DIM}·${RESET} admin server    : 127.0.0.1:3002"
    [[ -d "$YT_SERVER_DIR" ]] && \
    echo -e "  ${DIM}·${RESET} yt-server       : 127.0.0.1:9000  ${DIM}(VPS download engine; the backend is its only client)${RESET}"
    [[ -d "$POT_SERVER_DIR" ]] && \
    echo -e "  ${DIM}·${RESET} PO-token provider: 127.0.0.1:${POT_PORT}  ${DIM}(bgutil — YouTube bot-check bypass)${RESET}"
    echo ""

    echo -e "  ${BOLD}Pages${RESET}"
    echo -e "  ${DIM}·${RESET} ${base}/"
    echo -e "  ${DIM}·${RESET} ${base}/pages/donate.html"
    echo ""

    echo -e "  ${BOLD}Backend-dependent tools${RESET}"
    for t in "url-shortener" "pastebin" "file-share"; do
        echo -e "  ${DIM}·${RESET} ${base}/tools/${t}/"
    done
    echo ""

    echo -e "  ${BOLD}Sample tools (browser-local, no backend)${RESET}"
    for t in "currency" "password-generator" "qr-generator" "hash-generator" \
             "ip-location" "my-ip" "loan-calculator" "unit-converter" \
             "ai-token-counter" "yt-downloader"; do
        echo -e "  ${DIM}·${RESET} ${base}/tools/${t}/"
    done
    echo ""

    echo -e "  ${BOLD}API health checks${RESET}"
    echo -e "  ${DIM}·${RESET} api server      : ${base}/tools-api/health"
    echo -e "  ${DIM}·${RESET} YouTube queue   : ${base}/yt-api/status"
    echo ""

    press_enter
}

_admin_backup_db() {
    local backup_dir="/opt/office-tools/backups"
    local db_file="/opt/office-tools/data/tools.db"
    section "Backup Database"

    # Backups hold every paste, short URL and share record: root-only directory and files.
    if ! mkdir -p "$backup_dir" || ! chmod 700 "$backup_dir"; then
        warn "Could not create $backup_dir with mode 700 — backup not taken."
        press_enter; return 0
    fi
    chmod 600 "${backup_dir}"/tools_backup_*.db 2>/dev/null || true

    if [[ ! -f "$db_file" ]]; then
        warn "SQLite database not found at $db_file — backend not installed or not yet started."
        press_enter; return 0
    fi

    local ts; ts=$(date +%Y%m%d_%H%M%S)
    local backup_file="${backup_dir}/tools_backup_${ts}.db"
    local ok=false

    # A plain cp of a live WAL database can miss committed pages still in -wal, so a
    # backup is never a cp: sqlite3's .backup and SQLite's VACUUM INTO (run through the
    # node the services use, so the sqlite3 CLI is optional) both take a consistent copy
    # while the servers keep running.
    if command -v sqlite3 &>/dev/null; then
        info "Backing up SQLite database (sqlite3 .backup)…"
        if ( umask 077; sqlite3 "$db_file" ".backup '${backup_file}'" ); then
            ok=true
        else
            warn "sqlite3 .backup failed — trying node's VACUUM INTO"
            rm -f "$backup_file"
        fi
    fi
    if [[ "$ok" != true ]] && command -v node &>/dev/null; then
        info "Backing up SQLite database (node VACUUM INTO)…"
        if ( umask 077; node --no-warnings -e '
            const { DatabaseSync } = require("node:sqlite");
            const db = new DatabaseSync(process.argv[1]);
            db.prepare("VACUUM INTO ?").run(process.argv[2]);
            db.close();' "$db_file" "$backup_file" ); then
            ok=true
        else
            rm -f "$backup_file"
        fi
    fi
    # Both run as root: if one had to create -wal/-shm, give them back to the database's
    # owner so the services can still open the database.
    local _side
    for _side in "${db_file}-wal" "${db_file}-shm"; do
        if [[ -e "$_side" ]]; then chown --reference="$db_file" "$_side" 2>/dev/null || true; fi
    done
    if [[ "$ok" == true ]]; then
        chmod 600 "$backup_file" 2>/dev/null || true
        success "Backup saved: $backup_file"
    else
        warn "Backup failed — check disk space and permissions (no sqlite3 CLI and node:sqlite unavailable? apt install sqlite3)"
    fi

    # Show last 5 backups
    echo ""
    echo -e "  ${BOLD}Recent backups:${RESET}"
    ls -lh "${backup_dir}"/tools_backup_*.db 2>/dev/null \
        | tail -5 \
        | awk '{printf "  · %s  (%s)\n", $NF, $5}' \
        || echo -e "  ${DIM}(none)${RESET}"
    echo ""
    press_enter
}

_admin_restore_db() {
    local backup_dir="/opt/office-tools/backups"
    local db_file="/opt/office-tools/data/tools.db"
    section "Restore Database"

    # List backups
    local backups=()
    while IFS= read -r f; do
        [[ -f "$f" ]] && backups+=("$f")
    done < <(ls -t "${backup_dir}"/tools_backup_*.db 2>/dev/null)

    if [[ "${#backups[@]}" -eq 0 ]]; then
        warn "No backups found in ${backup_dir}."
        press_enter; return 0
    fi

    echo -e "  ${BOLD}Available backups:${RESET}"
    local i=1
    for f in "${backups[@]}"; do
        local sz; sz=$(du -sh "$f" 2>/dev/null | cut -f1)
        printf "    ${CYAN}%d)${RESET}  %-50s %s\n" "$i" "$(basename "$f")" "$sz"
        ((i++))
    done
    echo ""
    echo -ne "  Select backup number (0 to cancel): "
    read -r _sel
    [[ "$_sel" == "0" ]] || [[ -z "$_sel" ]] && return 0

    if ! [[ "$_sel" =~ ^[0-9]+$ ]] || (( _sel < 1 || _sel > ${#backups[@]} )); then
        warn "Invalid selection."; press_enter; return 0
    fi

    local chosen="${backups[$(( _sel - 1 ))]}"
    echo ""
    echo -e "  ${YELLOW}${BOLD}WARNING: This will overwrite the current database with:${RESET}"
    echo -e "  ${YELLOW}$(basename "$chosen")${RESET}"
    echo ""
    ask_proceed "Proceed" || return 0

    # The database must stay owned by the user the API unit runs as, or the service
    # can open it read-only at best. Read that user from the unit itself.
    local svc_user svc_group
    svc_user=$(systemctl show -p User --value office-tools-api 2>/dev/null) || true
    svc_group=$(systemctl show -p Group --value office-tools-api 2>/dev/null) || true
    svc_user="${svc_user:-www-data}"
    svc_group="${svc_group:-$svc_user}"

    # The copy is made beside the database first, so a failing copy (disk full, unreadable
    # backup) leaves the current database and its -wal untouched.
    local staged="${db_file}.restore.$$"
    info "Preparing the backup copy…"
    if ! ( umask 077; cp "$chosen" "$staged" ); then
        rm -f "$staged"
        warn "Restore cancelled — could not copy $(basename "$chosen") next to the database (disk space? backup readable?). Nothing was changed."
        press_enter; return 0
    fi

    _admin_db_services stop
    info "Restoring backup…"
    # A -wal left by the replaced database would be replayed onto the restored file and
    # corrupt it; both services are stopped, so these belong to the database being discarded.
    if ! rm -f "${db_file}-wal" "${db_file}-shm"; then
        rm -f "$staged"
        warn "Could not remove ${db_file}-wal/-shm — database NOT restored"
    elif ! mv -f "$staged" "$db_file"; then
        rm -f "$staged"
        warn "Could not move the backup into place — database NOT restored"
    else
        success "Restore complete"
        chown "${svc_user}:${svc_group}" "$db_file" 2>/dev/null \
            || warn "Could not chown $db_file to ${svc_user}:${svc_group} — the services may not be able to write it"
        chmod 640 "$db_file" 2>/dev/null || warn "Could not chmod 640 $db_file"
    fi

    # The admin server rebuilds the tool-state markers and the sitemap from the restored
    # rows when it starts.
    _admin_db_services start
    press_enter
}

# Both the API and the admin server hold tools.db open in WAL mode. Anything that replaces
# or copies the main file must have BOTH stopped, or the survivor keeps the old file's
# -wal/-shm and the two processes stop sharing one WAL index.
# stop: stops whichever of the two units are running and remembers them;
# start: starts those again (and the API even when it was not running, as it always did).
_ADMIN_DB_WAS_ACTIVE=()
_admin_db_services() {
    local action="$1" unit
    case "$action" in
        stop)
            _ADMIN_DB_WAS_ACTIVE=()
            info "Stopping the admin and API servers…"
            for unit in office-tools-admin office-tools-api; do
                if systemctl is-active --quiet "$unit" 2>/dev/null; then
                    _ADMIN_DB_WAS_ACTIVE+=("$unit")
                    systemctl stop "$unit" 2>/dev/null || warn "Could not stop ${unit}"
                fi
            done
            sleep 1
            ;;
        start)
            info "Restarting the API and admin servers…"
            for unit in office-tools-api office-tools-admin; do
                if [[ "$unit" == "office-tools-api" ]] || [[ " ${_ADMIN_DB_WAS_ACTIVE[*]:-} " == *" ${unit} "* ]]; then
                    systemctl start "$unit" 2>/dev/null \
                        && success "${unit} running" \
                        || warn "${unit} failed to start — check: journalctl -u ${unit} -n 20"
                fi
            done
            ;;
    esac
    return 0
}

_admin_clean_logs() {
    section "Clean Old Logs"
    mkdir -p "$LOG_DIR"

    local count
    count=$(find "$LOG_DIR" -type f -name "*.log" -mtime +30 2>/dev/null | wc -l)
    echo -e "  Log directory : ${LOG_DIR}"
    echo -e "  Total size    : $(du -sh "$LOG_DIR" 2>/dev/null | cut -f1)"
    echo -e "  Logs > 30 days: ${count} file(s)"
    echo ""

    if [[ "$count" -eq 0 ]]; then
        info "No logs older than 30 days — nothing to clean."
        press_enter; return 0
    fi

    ask_proceed "Delete ${count} log file(s) older than 30 days" || return 0
    find "$LOG_DIR" -type f -name "*.log" -mtime +30 -delete
    success "Deleted ${count} old log file(s)."

    # Also rotate nginx logs if present
    if [[ -d /var/log/nginx ]]; then
        local nginx_old
        nginx_old=$(find /var/log/nginx -type f -name "*.log.*" -mtime +30 2>/dev/null | wc -l)
        if [[ "$nginx_old" -gt 0 ]]; then
            find /var/log/nginx -type f -name "*.log.*" -mtime +30 -delete
            success "Deleted ${nginx_old} old nginx rotated log(s)."
        fi
    fi

    press_enter
}

_admin_purge_temp() {
    section "Purge Temp Files"
    local purged=false

    # ── File-share uploads ─────────────────────────────────────────────────
    local uploads_dir="/opt/office-tools/data/uploads"
    if [[ -d "$uploads_dir" ]]; then
        local fs_count fs_size
        fs_count=$(find "$uploads_dir" -type f 2>/dev/null | wc -l)
        fs_size=$(du -sh "$uploads_dir" 2>/dev/null | cut -f1 || echo "0")

        echo -e "  ${BOLD}File-share uploaded files${RESET}  (${uploads_dir})"
        echo -e "  Files : ${fs_count}   Size : ${fs_size}"
        echo -e "  ${DIM}Note: these are files shared via the File Share tool.${RESET}"
        echo -e "  ${YELLOW}Warning: deleting removes files from active shares.${RESET}"

        if [[ "$fs_count" -gt 0 ]]; then
            echo -ne "  Delete ALL uploaded files? [y/N]: "; read -r _r; _r="${_r:-N}"
            if [[ "${_r,,}" == "y" ]]; then
                find "$uploads_dir" -type f -delete 2>/dev/null
                success "Deleted ${fs_count} uploaded file(s)."
                purged=true
            fi
        fi
    else
        echo -e "  ${DIM}File-share uploads dir not found — backend not installed.${RESET}"
    fi
    echo ""

    $purged || info "Nothing was deleted."
    press_enter
}

_admin_feedback_email() {
    section "Feedback Notification Emails"
    if [[ ! -f "$BACKEND_DIR/.env" ]]; then
        warn "Backend not installed — run Option 2 first."
        press_enter; return 0
    fi

    local cur1 cur2
    cur1=$(grep '^NOTIFY_EMAIL=' "$BACKEND_DIR/.env" 2>/dev/null \
        | cut -d= -f2- | tr -d '"' | tr -d "'")
    cur2=$(grep '^NOTIFY_EMAIL_2=' "$BACKEND_DIR/.env" 2>/dev/null \
        | cut -d= -f2- | tr -d '"' | tr -d "'")

    echo -e "  ${DIM}Current primary  : ${cur1:-(not set)}${RESET}"
    echo -e "  ${DIM}Current secondary: ${cur2:-(not set)}${RESET}"
    echo ""
    echo -e "  ${DIM}Leave blank to keep current value. Enter '-' to clear.${RESET}"
    echo ""

    echo -ne "  Primary email: "; read -r _e1
    echo -ne "  Secondary email (optional): "; read -r _e2

    [[ "$_e1" == "-" ]] && _e1=""
    [[ "$_e2" == "-" ]] && _e2=""
    [[ -z "$_e1" ]] && _e1="$cur1"
    [[ -z "$_e2" ]] && _e2="$cur2"

    _update_notify_env "$_e1" "$_e2"
    systemctl restart office-tools-api 2>/dev/null \
        && success "Feedback emails updated and API server restarted." \
        || warn "Could not restart API server — check: journalctl -u office-tools-api -n 10"
    press_enter
}

_admin_update_yt_server() {
    section "Update yt-server"
    if [[ ! -d "$YT_SERVER_DIR" ]]; then
        warn "yt-server not installed — run Option 1 first."
        press_enter; return 0
    fi

    ask_proceed "Sync yt-server from repo, update yt-dlp + PO-token provider, and restart services" || return 0

    # yt-server is only an internal engine of the backend's download queue: it answers only
    # the backend (shared YT_ENGINE_SECRET), and visitors reach the queue through the /yt-api/
    # nginx locations and the page. Updating yt-server alone against an older backend, page or
    # vhost leaves the page down, so this applies the same pieces Option 5 does, from the repo
    # copy already on this box (no git pull): page, backend (secrets + env), yt-server, nginx.
    install_ytdlp || warn "yt-dlp update incomplete — see the warnings above"
    setup_pot_provider || warn "PO-token provider update incomplete — see the warnings above"
    (
        load_conf
        sync_frontend "${DOMAIN:-}"
        if [[ -d "$BACKEND_DIR" ]]; then sync_backend; fi
        sync_yt_server
        refresh_nginx_config
    ) || warn "Part of the update failed — see the messages above, then run Option 5"

    systemctl is-active --quiet office-tools-cobalt \
        && success "yt-server updated and running" \
        || warn "yt-server restart failed — check: journalctl -u office-tools-cobalt -n 20"
    press_enter
}



# ─── Option 6 → n: YouTube downloads — on/off and engine ────────────────────────
# The same switches as the web admin (Settings and the YouTube page; cli.js yt-download and
# cli.js yt-engine, audited as the CLI).
#   on/off   Off = nginx answers the page's /yt-api/ paths with 503 server_off from a marker
#            file, and the page sends visitors to its app and offline-library tabs. Use this
#            rather than pausing the tool: a paused tool takes those tabs down too.
#   engine   home = the operator's own computer downloads (residential IP, pulls jobs over
#            HTTPS); vps = yt-server on this box. Switching moves the waiting queue over.
# Codes, the worker key, the proxy and the cache are managed in the web admin only.
_admin_yt_download_switch() {
    local _ans
    section "YouTube downloads"
    if ! _admin_cli yt-download status; then
        warn "Could not read the switch (the web admin is installed by Option 5)."
        press_enter; return 0
    fi
    echo ""
    if ! _admin_cli yt-engine status; then
        warn "Could not read the engine and worker state — run Option 5 so the admin CLI is current."
    fi
    if [[ ! -f "$OT_NGINX_SNIPPET_DIR/yt-api.conf" ]] \
        || ! grep -q 'yt-download\.off' "$OT_NGINX_SNIPPET_DIR/yt-api.conf" 2>/dev/null \
        || { [[ -n "${NGINX_CONF_PATH:-}" && -f "$NGINX_CONF_PATH" ]] && ! grep -q 'yt-api\.conf' "$NGINX_CONF_PATH" 2>/dev/null; }; then
        warn "The nginx config predates the download queue — run Option 5 once so /yt-api/ reaches it."
    fi
    echo ""
    echo -e "  ${BOLD}on${RESET} / ${BOLD}off${RESET}    server downloads"
    echo -e "  ${BOLD}home${RESET} / ${BOLD}vps${RESET}  engine: your home download computer, or yt-server on this box"
    echo -ne "  Choose [on / off / home / vps / 0 to cancel]: "; read -r _ans
    _ans="${_ans,,}"
    case "$_ans" in
        on|off)
            if _admin_cli yt-download "$_ans"; then
                success "Server downloads are ${_ans}."
            else
                warn "The switch did not apply — see the message above."
            fi ;;
        home|vps)
            if _admin_cli yt-engine "$_ans"; then
                success "Download engine: ${_ans}."
            else
                warn "The engine did not change — see the message above."
            fi ;;
        ""|0) info "Nothing changed." ;;
        *)    warn "Answer on, off, home or vps." ;;
    esac
    press_enter
    return 0
}

# ─── Option 6 → j: retired ────────────────────────────────────────────────────
# YouTube login cookies are gone: downloads come from the home worker's residential IP (or
# yt-server with the PO-token provider), and every deploy deletes what the cookie support
# left behind (yt_cookie_cleanup in lib/youtube.sh). The key answers instead of "Invalid"
# so an operator following old notes learns where the feature went.
_admin_yt_cookies_retired() {
    section "YouTube cookies"
    info "YouTube cookies were removed — downloads now use the home worker (web admin → YouTube)."
    echo -e "  ${DIM}Any cookie file, keep-alive cron and .env keys left from before are deleted by Options 1, 5 and 6 → h.${RESET}"
    press_enter
    return 0
}
