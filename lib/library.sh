# =============================================================================
# Office Tools — Offline library: folders, manifest, download host, Option 6 → m
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# The YouTube Downloader page's "Offline library" tab lists curated files from
# manifest.json. The files live OUTSIDE the web root: sync_frontend's rsync --delete would
# wipe anything under WEB_ROOT. Layout (all root:root, dirs 0755, files 0644):
#   incoming/<topic>/<file> + <file>.meta.json   uploads (scp), never served
#   files/<topic>/…                              published, served by nginx (library-files.conf)
#   removed/<date>/<topic>/…                     taken down by Option 6 → m → 4, not served
#   library.conf                                 LIBRARY_HOST (not deploy.conf: save_conf rewrites
#                                                that file with exactly three keys)
#   manifest.json                                built by backend/lib/library-manifest.js
#
# Serving: Cloudflare's terms reserve video and other large files on its CDN for paid
# services, so the files are meant for a DNS-only (grey-cloud) download host, LIBRARY_HOST,
# with its own isolated vhost and certificate. While no host is serving, the main domain
# serves them under /offline-library/files/ (works, but through Cloudflare when proxied).
# The main-site locations are the snippet library.conf, rewritten whenever the host's state
# changes, so the switch never needs the whole main vhost rewritten.
#
# Everything here is best-effort for the deploy: a failure warns and the main site, and the
# deploy, carry on. The functions run with errexit effectively off (callers use `fn || …`),
# so every filesystem, nginx and certbot step is checked where it happens.
LIBRARY_ROOT="/opt/office-tools/library"
LIBRARY_CONF="${LIBRARY_ROOT}/library.conf"
# The published-file extensions; must match EXTS in backend/lib/library-manifest.js.
LIBRARY_EXTS="mp4|m4a|mp3|webm|opus|ogg|zim|pdf|epub"
LIBRARY_MAIN_BASE="/offline-library/files/"

# ─── Folders and settings ──────────────────────────────────────────────────────
library_ensure_dirs() {
    local d
    for d in "$LIBRARY_ROOT" "$LIBRARY_ROOT/incoming" "$LIBRARY_ROOT/files" "$LIBRARY_ROOT/removed"; do
        if [[ -L "$d" ]]; then
            warn "$d is a symlink — refusing to use it"
            return 1
        fi
        mkdir -p "$d" || { warn "Could not create $d"; return 1; }
        chown root:root "$d" || { warn "Could not chown $d to root:root"; return 1; }
        chmod 755 "$d" || { warn "Could not chmod 755 $d"; return 1; }
    done
    _library_selinux
    return 0
}

# nginx (httpd_t) must be able to read files/ and manifest.json. A moved file keeps the
# label it got in incoming/, so the whole tree is labelled.
_library_selinux() {
    if [[ "${OS_FAMILY:-}" == "rhel" ]]; then
        chcon -R -t httpd_sys_content_t "$LIBRARY_ROOT" 2>/dev/null || true
    fi
    return 0
}

# Value of LIBRARY_HOST in library.conf, lower-cased, or '' when absent or not a valid
# hostname. Silent: it is used inside $(…).
_library_host() {
    local line
    line=$(grep -E '^LIBRARY_HOST=' "$LIBRARY_CONF" 2>/dev/null | tail -n1) || line=""
    line="${line#*=}"; line="${line#\"}"; line="${line%\"}"
    line="${line,,}"
    if [[ -n "$line" ]] && valid_domain "$line"; then
        printf '%s' "$line"
    fi
    return 0
}

_library_conf_write() {
    local host="$1" tmp="${LIBRARY_CONF}.new"
    {
        printf '%s\n' '# Office Tools — Offline library settings (managed by deploy.sh, Option 6 → m → 6)' \
            '# LIBRARY_HOST: the DNS-only download hostname; empty = files are served by the main domain.'
        printf 'LIBRARY_HOST="%s"\n' "$host"
    } > "$tmp" || { rm -f "$tmp"; warn "Could not write $tmp"; return 1; }
    chmod 644 "$tmp" || { rm -f "$tmp"; warn "Could not chmod $tmp"; return 1; }
    mv -f "$tmp" "$LIBRARY_CONF" || { rm -f "$tmp"; warn "Could not install $LIBRARY_CONF"; return 1; }
    return 0
}

_library_vhost_path() {
    if [[ "${OS_FAMILY:-}" == "debian" ]]; then
        echo "/etc/nginx/sites-available/office-tools-library"
    else
        echo "/etc/nginx/conf.d/office-tools-library.conf"
    fi
}
_library_vhost_link() { echo "/etc/nginx/sites-enabled/office-tools-library"; }

_library_has_cert() {
    local host="$1"
    [[ -n "$host" && -f "/etc/letsencrypt/live/${host}/fullchain.pem" && -f "/etc/letsencrypt/live/${host}/privkey.pem" ]]
}

# The download host that is actually serving: set, with a certificate, and with our vhost
# in place in its HTTPS form (the vhost writer removes the file when nginx rejects it).
# Prints '' otherwise. Silent: it is used inside $(…).
_library_active_host() {
    local host conf
    host="$(_library_host)"
    [[ -n "$host" ]] || return 0
    _library_has_cert "$host" || return 0
    conf="$(_library_vhost_path)"
    if [[ -f "$conf" ]] && grep -q 'listen 443 ssl;' "$conf" 2>/dev/null; then
        printf '%s' "$host"
    fi
    return 0
}

# The manifest's "base": where the page sends each download.
_library_base() {
    local host
    host="$(_library_active_host)"
    if [[ -n "$host" ]]; then
        printf 'https://%s/files/' "$host"
    else
        printf '%s' "$LIBRARY_MAIN_BASE"
    fi
}

# Runs the library engine from the repo copy: it needs node and no npm packages, so it
# works on a box without the optional backend. Returns the engine's exit code
# (0 ok, 1 refused/failed or some uploads left behind, 2 usage).
_library_node() {
    local js="$REPO_DIR/backend/lib/library-manifest.js"
    command -v node >/dev/null 2>&1 || { warn "node not found — run Option 1"; return 1; }
    [[ -f "$js" ]] || { warn "$js not found — run Option 5"; return 1; }
    node "$js" "$@"
}

_library_rebuild() {
    local base
    base="$(_library_base)"
    if ! _library_node build --root "$LIBRARY_ROOT" --base "$base"; then
        warn "The library list (manifest.json) was not rebuilt — see the error above."
        return 1
    fi
    _library_selinux
    return 0
}

# ─── nginx: main-site locations (snippet library.conf) ──────────────────────────
# Included by both main vhost writers (lib/nginx.sh). The manifest is an exact match, so it
# wins over the server's .json deny regex; the files location is ^~, so no server-level
# regex runs for it and library-files.conf repeats the denies it needs.
_library_main_conf_body() {
    local host="$1" d="$OT_NGINX_SNIPPET_DIR"
    cat << LIBMAINEOF
# Office Tools — Offline library on the main site (managed by deploy.sh; lib/library.sh)
# The YouTube Downloader page reads the manifest from here (same origin, no CORS).
location = /offline-library/manifest.json {
    alias ${LIBRARY_ROOT}/manifest.json;
    default_type application/json;
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-cache" always;
}
LIBMAINEOF
    if [[ -n "$host" ]]; then
        cat << LIBREDIREOF
# Files are served by the DNS-only download host, so no media byte passes through Cloudflare.
# 302, not 301: the host can be changed or cleared (Option 6 → m → 6), and browsers keep a 301.
location ^~ /offline-library/files/ {
    rewrite ^/offline-library/files/(.*)\$ https://${host}/files/\$1 redirect;
}
LIBREDIREOF
    else
        cat << LIBFILESEOF
# No download host is serving, so the files are served here. Behind Cloudflare this sends
# video through its CDN, which its terms reserve for paid services: set a download host
# with Option 6 → m → 6.
location ^~ /offline-library/files/ {
    alias ${LIBRARY_ROOT}/files/;
    include ${d}/library-files.conf;
}
LIBFILESEOF
    fi
}

# Writes library.conf for the host that is serving now. Called by _nginx_write_snippets,
# which tests and reloads.
_library_write_main_snippet() {
    _library_main_conf_body "$(_library_active_host)" > "$OT_NGINX_SNIPPET_DIR/library.conf" \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/library.conf"; return 1; }
    return 0
}

# Brings library.conf in line with the host's current state outside a full vhost write:
# test, reload, and put the previous file back when the test fails.
_library_apply_main_snippet() {
    local f="$OT_NGINX_SNIPPET_DIR/library.conf" new old="" had=0
    [[ -d "$OT_NGINX_SNIPPET_DIR" ]] || return 0
    command -v nginx >/dev/null 2>&1 || return 0
    new="$(_library_main_conf_body "$(_library_active_host)")" \
        || { warn "Could not build $f"; return 1; }
    if [[ -f "$f" ]]; then
        old="$(cat "$f")" || { warn "Could not read $f"; return 1; }
        had=1
    fi
    [[ "$had" -eq 1 && "$old" == "$new" ]] && return 0
    printf '%s\n' "$new" > "$f" || { warn "Could not write $f"; return 1; }
    if ! nginx -t >/dev/null 2>&1; then
        if [[ "$had" -eq 1 ]]; then
            printf '%s\n' "$old" > "$f" || warn "Could not restore $f"
        else
            rm -f "$f" || warn "Could not remove $f"
        fi
        warn "nginx -t failed with the new $f — previous file kept (run: nginx -t)"
        return 1
    fi
    systemctl reload nginx || { warn "nginx reload failed — run: systemctl status nginx"; return 1; }
    return 0
}

# ─── nginx: the download host (isolated vhost, like setup_ip_echo) ──────────────
_library_vhost_body() {
    local host="$1" d="$OT_NGINX_SNIPPET_DIR" cert="/etc/letsencrypt/live/${1}"
    cat << LIBHTTPEOF
# Office Tools — Offline library download host (managed by deploy.sh; lib/library.sh)
# DNS-only (grey cloud) on purpose: large media files must not pass through Cloudflare's
# CDN. Serves ${LIBRARY_ROOT}/files/ under /files/ and nothing else. No origin-pull.conf,
# as nothing is proxied; realip.conf believes CF-Connecting-IP only from Cloudflare's own
# ranges, so every visitor here keeps its socket address.
server {
    listen 80;
    listen [::]:80;
    server_name ${host};
    server_tokens off;
    include ${d}/realip.conf;
    access_log ${OT_NGINX_ACCESS_LOG} office_tools_noquery;
    # certbot certonly --nginx adds an exact-match ACME location while it validates; that
    # wins over this location, where a server-level return would not let it run.
    location / {
        return 301 https://\$host\$request_uri;
    }
}
LIBHTTPEOF
    _library_has_cert "$host" || return 0
    cat << LIBHTTPSEOF

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name ${host};
    server_tokens off;
    include ${d}/realip.conf;
    access_log ${OT_NGINX_ACCESS_LOG} office_tools_noquery;

    # The same TLS settings as the main vhost (write_nginx_https in lib/nginx.sh).
    ssl_certificate     ${cert}/fullchain.pem;
    ssl_certificate_key ${cert}/privkey.pem;
    ssl_protocols             TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;

    include ${d}/security-headers.conf;

    location ^~ /files/ {
        alias ${LIBRARY_ROOT}/files/;
        include ${d}/library-files.conf;
    }
LIBHTTPSEOF
    if [[ -n "${DOMAIN:-}" ]]; then
        cat << LIBHOMEEOF
    # The library is browsed on the main site.
    location = / {
        return 302 https://${DOMAIN}/tools/yt-downloader/#library;
    }
LIBHOMEEOF
    fi
    cat << LIBTAILEOF
    location / {
        return 404;
    }
}
LIBTAILEOF
}

_library_vhost_remove() {
    local conf rc=0
    conf="$(_library_vhost_path)"
    rm -f "$conf" || { warn "Could not remove $conf"; rc=1; }
    if [[ "${OS_FAMILY:-}" == "debian" ]]; then
        rm -f "$(_library_vhost_link)" || { warn "Could not remove $(_library_vhost_link)"; rc=1; }
    fi
    return "$rc"
}

# Writes the download-host vhost (HTTPS block only once the certificate exists), tests
# and reloads. On a failed test the vhost is removed, so the main site is never affected.
_library_write_vhost() {
    local host="$1" conf out f
    conf="$(_library_vhost_path)"
    command -v nginx >/dev/null 2>&1 || { warn "nginx not installed — download host not written"; return 1; }
    for f in realip.conf security-headers.conf library-files.conf; do
        [[ -f "$OT_NGINX_SNIPPET_DIR/$f" ]] \
            || { warn "$OT_NGINX_SNIPPET_DIR/$f is missing — run Option 5 first, then set the download host again"; return 1; }
    done
    grep -q 'office_tools_library_conn' "$OT_NGINX_HTTP_CONF" 2>/dev/null \
        || { warn "$OT_NGINX_HTTP_CONF predates the offline library — run Option 5 first"; return 1; }
    # A config that already fails is someone else's problem to fix first; changing ours
    # then could only make the result harder to read.
    nginx -t >/dev/null 2>&1 \
        || { warn "nginx -t already fails on this server — download host not changed (run: nginx -t)"; return 1; }

    _library_vhost_body "$host" > "$conf" \
        || { warn "Could not write $conf"; _library_vhost_remove; return 1; }
    if [[ "${OS_FAMILY:-}" == "debian" ]]; then
        ln -sf "$conf" "$(_library_vhost_link)" \
            || { warn "Could not enable $conf"; _library_vhost_remove; return 1; }
    fi
    if ! out=$(nginx -t 2>&1); then
        printf '%s\n' "$out" | tail -n 5
        warn "nginx -t failed with the download-host vhost — removed it; the main site is untouched."
        _library_vhost_remove
        return 1
    fi
    systemctl reload nginx || { warn "nginx reload failed — run: systemctl status nginx"; return 1; }
    return 0
}

# certonly, never the installer: the vhost is rewritten by every deploy and would lose
# anything certbot put in it. The deploy hook makes a renewal load the new certificate.
_library_get_cert() {
    local host="$1"
    command -v certbot >/dev/null 2>&1 || { warn "certbot not installed — run Option 1"; return 1; }
    if ! valid_email "${EMAIL:-}"; then
        warn "No SSL email in deploy.conf (set it with Option 2) — certificate for ${host} not requested"
        return 1
    fi
    certbot certonly --nginx -d "$host" --non-interactive --agree-tos -m "$EMAIL" \
        --keep-until-expiring --deploy-hook "systemctl reload nginx"
}

# Brings the download host up as far as it goes: HTTP vhost, certificate, HTTPS vhost.
# Returns 1 when it is not serving HTTPS at the end.
_library_apply_host() {
    local host="$1"
    _library_write_vhost "$host" || return 1
    if ! _library_has_cert "$host"; then
        if ! _library_get_cert "$host"; then
            warn "No certificate for ${host} yet — is its A/AAAA record live and DNS only (grey cloud)?"
            return 1
        fi
        _library_write_vhost "$host" || return 1
    fi
    [[ -n "$(_library_active_host)" ]]
}

# ─── Deploy hook (Options 1 and 5) ──────────────────────────────────────────────
# Folders, the download host, the main-site snippet and the manifest, from the current
# code and settings. Never fails the deploy.
library_refresh() {
    local host conf
    section "Offline library"
    library_ensure_dirs || { warn "Offline library skipped — its folders could not be prepared"; return 0; }
    host="$(_library_host)"
    conf="$(_library_vhost_path)"
    if [[ -n "$host" ]]; then
        if _library_apply_host "$host"; then
            success "Download host serving: https://${host}/files/"
        else
            warn "Download host ${host} is not serving yet — files stay on the main domain (Option 6 → m → 6)."
        fi
    elif [[ -f "$conf" ]] && command -v nginx >/dev/null 2>&1; then
        # The host was cleared by hand: retire its vhost.
        if _library_vhost_remove && nginx -t >/dev/null 2>&1; then
            systemctl reload nginx || warn "nginx reload failed — run: systemctl status nginx"
        fi
    fi
    _library_apply_main_snippet || true
    if _library_rebuild; then
        success "Offline library list rebuilt (downloads from $(_library_base))"
    fi
    return 0
}

# ─── Option 6 → m: Offline library menu ─────────────────────────────────────────
library_menu() {
    local _sub host active
    while true; do
        load_conf
        section "Offline library"
        host="$(_library_host)"; active="$(_library_active_host)"
        echo -e "  ${DIM}Folder:${RESET}        ${LIBRARY_ROOT}"
        if [[ -n "$active" ]]; then
            echo -e "  ${DIM}Downloads from:${RESET} https://${active}/files/  ${DIM}(download host)${RESET}"
        elif [[ -n "$host" ]]; then
            echo -e "  ${DIM}Downloads from:${RESET} ${LIBRARY_MAIN_BASE}  ${YELLOW}(download host ${host} set, not serving yet)${RESET}"
        else
            echo -e "  ${DIM}Downloads from:${RESET} ${LIBRARY_MAIN_BASE}  ${DIM}(main domain — see 6)${RESET}"
        fi
        echo ""
        echo -e "    ${BOLD}1)${RESET}  Publish uploads + rebuild ${DIM}from incoming/ or a folder you name${RESET}"
        echo -e "    ${BOLD}2)${RESET}  Rebuild the list only     ${DIM}after a hand edit of a .meta.json${RESET}"
        echo -e "    ${BOLD}3)${RESET}  List items                ${DIM}topic · file · size · licence, and free disk${RESET}"
        echo -e "    ${BOLD}4)${RESET}  Remove an item            ${DIM}moves it to removed/ and rebuilds${RESET}"
        echo -e "    ${BOLD}5)${RESET}  Upload instructions       ${DIM}home-PC helper + scp lines for this server${RESET}"
        echo -e "    ${BOLD}6)${RESET}  Download host             ${DIM}show / set / clear the DNS-only hostname${RESET}"
        echo -e "    ${BOLD}0)${RESET}  Back"
        echo ""
        echo -ne "  Choose [0-6]: "; read -r _sub
        echo ""
        case "$_sub" in
            1) _library_menu_publish || true ;;
            2) _library_menu_rebuild || true ;;
            3) _library_menu_list    || true ;;
            4) _library_menu_remove  || true ;;
            5) _library_menu_upload_help || true ;;
            6) _library_menu_host    || true ;;
            0) return 0 ;;
            *) warn "Invalid: $_sub"; continue ;;
        esac
        press_enter
    done
}

_library_menu_publish() {
    local from="$LIBRARY_ROOT/incoming" ans rc=0
    library_ensure_dirs || return 1
    echo -ne "  Upload folder (Enter = ${from}, 0 = cancel): "; read -r ans
    [[ "$ans" == "0" ]] && return 0
    if [[ -n "$ans" ]]; then
        if [[ "$ans" != /* ]]; then
            warn "Give an absolute path, e.g. /home/<user>/library-incoming"
            return 1
        fi
        ans="${ans%/}"
        if [[ -L "$ans" || ! -d "$ans" ]]; then
            warn "$ans is not a folder"
            return 1
        fi
        from="$ans"
    fi
    if _library_node publish --root "$LIBRARY_ROOT" --from "$from" --base "$(_library_base)"; then
        rc=0
    else
        rc=$?
    fi
    _library_selinux
    case "$rc" in
        0) success "Published. The page shows the new items on its next load." ;;
        1) warn "Something was left in ${from} or refused — the reasons are listed above. Everything valid is published and the list rebuilt." ;;
        *) warn "The library engine did not run (exit ${rc})." ;;
    esac
    return 0
}

_library_menu_rebuild() {
    library_ensure_dirs || return 1
    _library_rebuild || return 1
    success "List rebuilt."
    return 0
}

_library_menu_list() {
    _library_node list --root "$LIBRARY_ROOT" || warn "Could not list the library."
    echo ""
    df -h "$LIBRARY_ROOT" 2>/dev/null || true
    local waiting
    waiting=$(find "$LIBRARY_ROOT/incoming" -type f 2>/dev/null | wc -l) || waiting="?"
    echo ""
    echo -e "  ${DIM}Files waiting in incoming/: ${waiting}${RESET}"
    return 0
}

_library_menu_remove() {
    local ans topic name src side dest
    _library_node list --root "$LIBRARY_ROOT" || true
    echo ""
    echo -ne "  Item to remove (topic/file, e.g. first-aid/cpr-basics.mp4; Enter = cancel): "; read -r ans
    [[ -z "$ans" || "$ans" == "0" ]] && return 0
    if [[ "$ans" == *..* || ! "$ans" =~ ^([a-z0-9][a-z0-9-]{0,39})/([a-z0-9][a-z0-9._-]{0,150}\.(${LIBRARY_EXTS}))$ ]]; then
        warn "Not a library item name: ${ans}"
        return 1
    fi
    topic="${BASH_REMATCH[1]}"; name="${BASH_REMATCH[2]}"
    src="$LIBRARY_ROOT/files/$topic/$name"
    side="${src}.meta.json"
    if [[ -L "$src" || ! -f "$src" ]]; then
        warn "Not found: files/${topic}/${name}"
        return 1
    fi
    ask_proceed "Move ${topic}/${name} to removed/ and rebuild the list" || return 0
    dest="$LIBRARY_ROOT/removed/$(date +%Y%m%d_%H%M%S)/$topic"
    mkdir -p "$dest" || { warn "Could not create $dest"; return 1; }
    # The media file first: once it is gone nothing is served, whatever happens next.
    mv -f -- "$src" "$dest/" || { warn "Could not move $src"; return 1; }
    if [[ -f "$side" && ! -L "$side" ]]; then
        mv -f -- "$side" "$dest/" || warn "Could not move $side — it is never served; remove it by hand"
    fi
    success "Moved to $dest/"
    _library_rebuild || return 1
    return 0
}

_library_menu_upload_help() {
    local ips
    ips=$(hostname -I 2>/dev/null | awk '{print $1}') || ips=""
    ips="${ips:-<server-ip>}"
    section "Adding files to the offline library"
    echo -e "  ${BOLD}1. On your own PC${RESET} ${DIM}(a home connection, where yt-dlp works), in a clone of the repo:${RESET}"
    echo -e "       node scripts/library-fetch.js list.txt --out library-out"
    echo -e "     ${DIM}list.txt, one item per line:  topic | url | licence [| title] [| licence_note]${RESET}"
    echo -e "     ${DIM}It writes library-out/<topic>/<file> + <file>.meta.json and prints the scp lines.${RESET}"
    echo ""
    echo -e "  ${BOLD}2. Upload${RESET} ${DIM}(SSH to the server's address, not a Cloudflare-proxied name):${RESET}"
    echo -e "       scp -r library-out/<topic> root@${ips}:${LIBRARY_ROOT}/incoming/"
    echo -e "     ${DIM}A non-root SSH user uploads to its home instead:${RESET}"
    echo -e "       scp -r library-out/<topic> <user>@${ips}:library-incoming/"
    echo ""
    echo -e "  ${BOLD}3. Publish${RESET}: Option 6 → m → 1 ${DIM}(Enter for incoming/, or /home/<user>/library-incoming)${RESET}"
    echo ""
    echo -e "  ${DIM}Each file needs its <file>.meta.json: title, source_url (https), licence${RESET}"
    echo -e "  ${DIM}(CC0-1.0, CC-BY-*, CC-BY-SA-*, CC-BY-NC*, CC-BY-ND-4.0, public-domain, permission + licence_note, own-work).${RESET}"
    echo -e "  ${DIM}Names: topic = a-z 0-9 -; file = a-z 0-9 . _ - ending .mp4 .m4a .mp3 .webm .opus .ogg .zim .pdf .epub${RESET}"
    return 0
}

_library_menu_host() {
    local host active ans suggest addrs mine old
    host="$(_library_host)"; active="$(_library_active_host)"
    section "Download host"
    if [[ -n "$active" ]]; then
        echo -e "  ${GREEN}●${RESET} ${active} serves https://${active}/files/"
    elif [[ -n "$host" ]]; then
        echo -e "  ${YELLOW}●${RESET} ${host} is set but not serving yet ${DIM}(certificate: $(_library_has_cert "$host" && echo yes || echo no))${RESET}"
        echo -e "    ${DIM}Files are served by the main domain until it is. Every deploy retries.${RESET}"
    else
        echo -e "  ${DIM}○ None — files are served under https://${DOMAIN:-<domain>}${LIBRARY_MAIN_BASE}${RESET}"
        echo -e "    ${DIM}Behind Cloudflare that sends video through its CDN, which its terms reserve for paid services.${RESET}"
    fi
    echo ""
    echo -e "  ${BOLD}DNS first${RESET}: an A record for the host → this server's IPv4 (and AAAA → its IPv6, if it"
    echo -e "  has one), set to ${BOLD}DNS only${RESET} (grey cloud) in Cloudflare. This shows the server's address,"
    echo -e "  which the ip4./ip6. hosts already do."
    echo ""
    echo -e "    ${BOLD}s)${RESET}  Set / change   ${BOLD}c)${RESET}  Clear   ${BOLD}0)${RESET}  Back"
    echo -ne "  Choose [s/c/0]: "; read -r ans
    case "${ans,,}" in
        s)
            if [[ ! -f "$OT_NGINX_SNIPPET_DIR/library-files.conf" ]]; then
                warn "The nginx config predates the offline library — run Option 5 first."
                return 1
            fi
            suggest=""
            [[ -n "${DOMAIN:-}" ]] && suggest="dl.$(_ipecho_apex "$DOMAIN")"
            echo -ne "  Download hostname${suggest:+ (Enter = ${suggest})}: "; read -r ans
            ans="${ans,,}"; ans="${ans:-$suggest}"
            [[ -z "$ans" || "$ans" == "0" ]] && return 0
            if ! valid_domain "$ans"; then
                warn "Not a valid hostname: ${ans}"
                return 1
            fi
            if [[ "$ans" == "${DOMAIN:-}" || "$ans" == ip4.* || "$ans" == ip6.* ]]; then
                warn "${ans} is already used by the site — pick its own name, e.g. ${suggest:-dl.example.org}"
                return 1
            fi
            addrs=$(getent ahosts "$ans" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ') || addrs=""
            mine=" $(hostname -I 2>/dev/null) "
            if [[ -z "$addrs" ]]; then
                warn "${ans} does not resolve yet — the certificate step fails until it does (every deploy retries)."
            else
                echo -e "  ${DIM}${ans} resolves to: ${addrs}${RESET}"
                local a ours=0
                for a in $addrs; do [[ "$mine" == *" $a "* ]] && ours=1; done
                if [[ "$ours" -eq 0 ]]; then
                    warn "None of those is an address of this server (hostname -I:${mine%% }) — is the record proxied (orange cloud)?"
                    warn "Proxied, the files would still go through Cloudflare."
                fi
            fi
            ask_proceed "Use ${ans} as the download host" || return 0
            old="$host"
            if [[ -n "$old" && "$old" != "$ans" ]]; then
                _library_vhost_remove || true
                info "The certificate for ${old} is kept; remove it with: certbot delete --cert-name ${old}"
            fi
            _library_conf_write "$ans" || return 1
            if _library_apply_host "$ans"; then
                success "Download host serving: https://${ans}/files/"
            else
                warn "${ans} is saved but not serving yet — files stay on the main domain. Fix DNS, then run this again or Option 5."
            fi
            _library_apply_main_snippet || true
            _library_rebuild || true
            ;;
        c)
            [[ -n "$host" ]] || { info "No download host is set."; return 0; }
            ask_proceed "Stop using ${host} (files go back to the main domain)" || return 0
            _library_conf_write "" || return 1
            _library_vhost_remove || true
            if nginx -t >/dev/null 2>&1; then
                systemctl reload nginx || warn "nginx reload failed — run: systemctl status nginx"
            else
                warn "nginx -t fails — not reloaded (run: nginx -t)"
            fi
            _library_apply_main_snippet || true
            _library_rebuild || true
            if _library_has_cert "$host"; then
                certbot delete --cert-name "$host" --non-interactive 2>/dev/null \
                    || warn "certbot delete failed — remove it with: certbot delete --cert-name ${host}"
            fi
            success "Download host cleared; files are served by the main domain."
            ;;
        *) return 0 ;;
    esac
    return 0
}
