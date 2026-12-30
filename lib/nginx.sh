# =============================================================================
# Office Tools — nginx vhost writers, SSL, ip-echo subdomains
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# ─── Shared snippets ───────────────────────────────────────────────────────────
# Included by absolute path from inside each Office Tools server block. The directory is
# globbed by neither the Debian (sites-enabled/, conf.d/) nor the RHEL (conf.d/,
# default.d/) layout, so nothing here is ever loaded at http level by accident.
OT_NGINX_SNIPPET_DIR="/etc/nginx/office-tools"

# Cloudflare edge ranges: https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6.
# ONE list for both uses — realip.conf (whose CF-Connecting-IP to believe) and the http-level
# geo (whose CF-IPCountry to believe) — so the two can never disagree. Refresh it, and the
# date, when Cloudflare announces a change.
OT_CF_RANGES_DATE="as published on 2026-11-12"
OT_CF_RANGES=(
    173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18
    108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17
    162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22
    2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32
    2a06:98c0::/29 2c0f:f248::/32
)

# Writes the snippets every vhost writer includes. Must run before any conf that
# includes them is tested, or `nginx -t` fails on the missing file. Returns 1 on failure;
# errexit is off when a caller guards it, so each write is checked here.
_nginx_write_snippets() {
    mkdir -p "$OT_NGINX_SNIPPET_DIR" \
        || { warn "Could not create $OT_NGINX_SNIPPET_DIR"; return 1; }

    # Real visitor address. set_real_ip_from/real_ip_header sit in each server block, not
    # at http level: a server-level value overrides an http-level one instead of clashing
    # with it, so another site on this box that sets real_ip_header in the http context
    # (or does not) can never turn this into a duplicate-directive `nginx -t` failure.
    {
        printf '%s\n' \
            '# Office Tools — real visitor address behind Cloudflare (managed by deploy.sh)' \
            '# Included inside each Office Tools server block. A request whose socket peer is a' \
            '# Cloudflare edge gets $remote_addr = its CF-Connecting-IP header; a request from any' \
            '# other address keeps its socket address and the header is ignored. So this is inert' \
            '# when the site is not behind Cloudflare, and a direct caller cannot spoof its address.' \
            "# Ranges: OT_CF_RANGES in lib/nginx.sh (${OT_CF_RANGES_DATE})."
        printf 'set_real_ip_from %s;\n' "${OT_CF_RANGES[@]}"
        printf 'real_ip_header CF-Connecting-IP;\n'
    } > "$OT_NGINX_SNIPPET_DIR/realip.conf" \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/realip.conf"; return 1; }

    # nginx drops EVERY inherited add_header in a block that declares its own add_header,
    # so this file is included at server level AND inside each location that adds one.
    cat > "$OT_NGINX_SNIPPET_DIR/security-headers.conf" << 'HDREOF' \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/security-headers.conf"; return 1; }
# Office Tools — security response headers (managed by deploy.sh)
# Included at server level and again in every location that has its own add_header.
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
add_header X-Frame-Options           "SAMEORIGIN"             always;
add_header X-Content-Type-Options    "nosniff"                always;
add_header Referrer-Policy           "strict-origin-when-cross-origin" always;
add_header Permissions-Policy        "camera=(self), microphone=(self), display-capture=(self), geolocation=()" always;
HDREOF

    # Static-site CSP. Included only in the locations that serve the site's own files, never
    # in a /tools-api/ or /yt-api/ location: the web-proxy route sends its own sandbox CSP,
    # and a second policy with base-uri would change how a proxied page resolves <base>.
    # The policy restricts nothing the pages load (scripts, styles, images, connections,
    # frames are all unrestricted); no page uses <object>, <embed> or <base>.
    cat > "$OT_NGINX_SNIPPET_DIR/csp-static.conf" << 'CSPEOF' \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/csp-static.conf"; return 1; }
# Office Tools — Content-Security-Policy for the static site (managed by deploy.sh)
# Included after security-headers.conf in each location that serves the site's files.
add_header Content-Security-Policy "object-src 'none'; base-uri 'self'; frame-ancestors 'self'" always;
CSPEOF

    # Coarse per-visitor limits for the API locations. The zones are defined at http level
    # in OT_NGINX_HTTP_CONF. Sized above every legitimate pattern: the app's own limiters
    # allow 240/min web-proxy fetches and up to 2000/min port probes per visitor, a proxied
    # page sends dozens of requests at once, and the app caps proxy fetches in flight at
    # 128 box-wide, so 200 connections per address never cuts one visitor's page view.
    cat > "$OT_NGINX_SNIPPET_DIR/limits-tools-api.conf" << 'LIMAPIEOF' \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/limits-tools-api.conf"; return 1; }
# Office Tools — request/connection limits for /tools-api/ locations (managed by deploy.sh)
# Zones: office_tools_api, office_tools_conn (defined in conf.d/00-office-tools-http.conf).
limit_req         zone=office_tools_api burst=400 nodelay;
limit_conn        office_tools_conn 200;
limit_req_status  429;
limit_conn_status 429;
LIMAPIEOF

    # /yt-api/ sees a handful of requests per download (submit, a status poll every few
    # seconds, the file) and the home worker's claim/heartbeat/chunk calls; no connection
    # limit, because a file download is one long connection per item.
    cat > "$OT_NGINX_SNIPPET_DIR/limits-yt-api.conf" << 'LIMYTEOF' \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/limits-yt-api.conf"; return 1; }
# Office Tools — request limit for the /yt-api/ locations (managed by deploy.sh)
# Zone: office_tools_yt (defined in conf.d/00-office-tools-http.conf).
limit_req         zone=office_tools_yt burst=40 nodelay;
limit_req_status  429;
LIMYTEOF

    # Offline library files (lib/library.sh). Included inside a ^~ prefix location that sets
    # the alias to the published folder: /offline-library/files/ on the main site and /files/
    # on the download host. ^~ stops the server-level regex scan, so the server's dotfile and
    # .json denies never run for these paths and are repeated here. The nested regex
    # locations inherit the alias. Only allow-listed extensions are served; every other path,
    # a folder included, is a 404, so there is no listing. disable_symlinks refuses a link
    # planted in the folder. The extension list must match EXTS in
    # backend/lib/library-manifest.js.
    cat > "$OT_NGINX_SNIPPET_DIR/library-files.conf" << LIBFILESEOF \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/library-files.conf"; return 1; }
# Office Tools — Offline library files (managed by deploy.sh; lib/library.sh)
disable_symlinks on;
autoindex        off;
location ~ /\\.           { return 404; }
location ~ \\.meta\\.json\$ { return 404; }
location ~ \\.(${LIBRARY_EXTS})\$ {
    limit_except GET HEAD { deny all; }
    default_type      application/octet-stream;
    # Browsers and download managers open several Range requests at once, and a family
    # shares one address. Zone in conf.d/00-office-tools-http.conf.
    limit_conn        office_tools_library_conn 4;
    limit_conn_status 429;
    max_ranges        1;
    sendfile          on;
    tcp_nopush        on;
    gzip              off;
    # This location adds headers, so it inherits none: the security headers come back here.
    include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
    # attachment: a phone saves the file instead of opening a player; the file name is the
    # URL's last segment, which the library keeps to a-z 0-9 . _ -
    add_header Content-Disposition "attachment"            always;
    add_header Cache-Control       "public, max-age=86400" always;
    add_header X-Robots-Tag        "noindex"               always;
}
location ~ . { return 404; }
LIBFILESEOF
    # library.conf: the main-site /offline-library/ locations (lib/library.sh).
    _library_write_main_snippet || return 1
    _nginx_write_admin_snippets || return 1
    # toolstate.conf + internal-secret.conf: the tool-state hooks (lib/nginx_toolstate.sh).
    _nginx_write_toolstate_snippets || return 1
    # reviews.conf: the POST limit of the public reviews (lib/nginx_reviews.sh).
    _nginx_write_reviews_snippet || return 1
    # origin-pull.conf: Cloudflare Authenticated Origin Pulls, by mode (lib/origin_pull.sh).
    _nginx_write_origin_pull_snippet || return 1
    # yt-api.conf: the YouTube Downloader's /yt-api/ locations.
    _nginx_write_yt_snippet || return 1
    return 0
}

# ─── YouTube Downloader: /yt-api/ ──────────────────────────────────────────────
# Written to yt-api.conf and included by BOTH server writers (HTTP-only and HTTPS), so the
# two can never disagree. Every /yt-api/ path goes to the backend's /api/yt/ routes, which
# own the codes, the queue and the cache; yt-server is not proxied at all (the backend
# reaches it over loopback with a shared secret). Every answer stays far under Cloudflare's
# 100 s origin timeout: the worker's long-poll is 25 s and files are sent by nginx itself.
#   /yt-api/worker/chunk  the home worker's upload chunks — the only large bodies (chunks
#                         are at most 64 MiB, under Cloudflare's 100 MB body limit)
#   /yt-api/worker/       the worker's other calls. NOT behind the off switch: a job in
#                         flight may still finish; the backend's claim hands out no new
#                         job while downloads are off.
#   /yt-api/              the page: status, codes, jobs, the file. The off switch (admin
#                         Settings, cli.js yt-download, Option 6 → n) answers here from a
#                         marker file, so it holds whatever the backend does.
#   /_ot_yt_files/        internal only: the backend's X-Accel-Redirect target for a
#                         finished file (sendfile, Range requests). Never reachable by URL.
#   /tools-api/api/yt/    404: the generic API prefix must not bypass the locations above.
# The worker's complete answers within ~20 s (202 pending while a large file is still being
# verified; the worker asks again), so the 60 s read timeout never cuts it.
# Bearer job ids travel in query strings, which the office_tools_noquery log format drops.
_nginx_write_yt_snippet() {
    local yd
    # The location tests a marker in this directory; a relative or empty path would make
    # nginx test the wrong file and the download switch would silently do nothing.
    if [[ "${OT_TOOLSTATE_DIR:-}" != /?* ]]; then
        warn "OT_TOOLSTATE_DIR is not an absolute path — the /yt-api/ download switch cannot be written"
        return 1
    fi
    yd="$(backend_yt_data_dir)"
    cat > "$OT_NGINX_SNIPPET_DIR/yt-api.conf" << YTAPIEOF \
        || { warn "Could not write $OT_NGINX_SNIPPET_DIR/yt-api.conf"; return 1; }
# Office Tools — YouTube Downloader /yt-api/ locations (managed by deploy.sh; lib/nginx.sh)
# Included in the HTTP-only and the HTTPS server block. No add_header in these locations:
# the server-level security headers stay inherited.
# The same routes under the generic /tools-api/ prefix would skip the off switch, the body
# limits and the rate zone below: the YouTube API is reachable only as /yt-api/.
location ^~ /tools-api/api/yt/ {
    return 404;
}
location ^~ /yt-api/worker/chunk {
    proxy_pass              http://127.0.0.1:3001/api/yt/worker/chunk;
    include                 ${OT_NGINX_SNIPPET_DIR}/limits-yt-api.conf;
    proxy_http_version      1.1;
    proxy_set_header        Host              \$host;
    proxy_set_header        X-Real-IP         \$remote_addr;
    proxy_set_header        X-Forwarded-For   \$remote_addr;
    proxy_set_header        CF-Connecting-IP  "";
    proxy_set_header        X-Forwarded-Proto \$scheme;
    client_max_body_size    72m;
    proxy_request_buffering off;
    proxy_read_timeout      120s;
    proxy_send_timeout      120s;
}
location ^~ /yt-api/worker/ {
    default_type            application/json;
    proxy_pass              http://127.0.0.1:3001/api/yt/worker/;
    include                 ${OT_NGINX_SNIPPET_DIR}/limits-yt-api.conf;
    proxy_http_version      1.1;
    proxy_set_header        Host              \$host;
    proxy_set_header        X-Real-IP         \$remote_addr;
    proxy_set_header        X-Forwarded-For   \$remote_addr;
    proxy_set_header        CF-Connecting-IP  "";
    proxy_set_header        X-Forwarded-Proto \$scheme;
    client_max_body_size    64k;
    proxy_read_timeout      60s;
    proxy_send_timeout      60s;
}
location ^~ /yt-api/ {
    default_type            application/json;
    if (-f ${OT_TOOLSTATE_DIR}/yt-download.off) { return 503 '{"status":"error","error":{"code":"server_off"}}'; }
    proxy_pass              http://127.0.0.1:3001/api/yt/;
    include                 ${OT_NGINX_SNIPPET_DIR}/limits-yt-api.conf;
    proxy_http_version      1.1;
    proxy_set_header        Host              \$host;
    proxy_set_header        X-Real-IP         \$remote_addr;
    proxy_set_header        X-Forwarded-For   \$remote_addr;
    proxy_set_header        CF-Connecting-IP  "";
    proxy_set_header        X-Forwarded-Proto \$scheme;
    client_max_body_size    16k;
    proxy_read_timeout      60s;
    proxy_send_timeout      60s;
    # The file route answers with X-Accel-Redirect, or streams the file itself when the
    # backend's YT_ACCEL_PREFIX is empty.
    proxy_buffering         off;
}
location ^~ /_ot_yt_files/ {
    internal;
    alias                   ${yd}/files/;
    default_type            application/octet-stream;
    sendfile                on;
    tcp_nopush              on;
    gzip                    off;
}
YTAPIEOF
    return 0
}

# ─── Admin locations ───────────────────────────────────────────────────────────
# /admin/ (the static UI in OT_ADMIN_UI_DIR) and /tools-admin-api/ (the admin server,
# lib/admin_service.sh), written to admin.conf and included in the HTTPS server block only.
#
# ONE piece of code decides who gets in: the admin server. With nginx's auth_request module
# nginx asks it (GET /gate) before serving each static file: 204 serve, 401 go to the login
# page, 403 a plain 404. Without the module — checked with `nginx -V` when this is written —
# /admin/ is proxied instead and the admin server makes the same decision and serves the
# files itself. A denied visitor and a stopped admin server both get nginx's plain 404.
#
# Every admin response is no-store, 404s and redirects included: Cloudflare caches .js/.css
# by extension unless told not to, a cached admin page would be shown to everyone, and a
# cached 404 would hide the admin from the operator.
OT_ADMIN_UPSTREAM="127.0.0.1:3002"

_nginx_has_auth_request() {
    local v
    v=$(nginx -V 2>&1) || v=""
    [[ "$v" == *http_auth_request_module* ]]
}

_nginx_write_admin_snippets() {
    local d="$OT_NGINX_SNIPPET_DIR" mode
    # An empty value would make the alias below "/", i.e. the whole filesystem.
    [[ "${OT_ADMIN_UI_DIR:-}" == /?* ]] || { warn "OT_ADMIN_UI_DIR is not set — admin locations not written"; return 1; }
    # The admin pages load only their own files (no inline script); Turnstile, when the
    # operator enables it for the login, needs its script and frame host.
    cat > "$d/csp-admin.conf" << 'CSPADMEOF' \
        || { warn "Could not write $d/csp-admin.conf"; return 1; }
# Office Tools — Content-Security-Policy for the admin UI (managed by deploy.sh)
add_header Content-Security-Policy "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self'; img-src 'self' data:; style-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" always;
CSPADMEOF

    # Shared by every location that proxies to the admin server. Only nginx's own values
    # reach it: X-Real-IP (the realip-resolved visitor) and X-OT-Country (empty unless the
    # peer was Cloudflare); the client's copies of these and of the CF headers are dropped.
    # 404 and 5xx become nginx's plain 404; 401/403/429 JSON passes through to the UI.
    cat > "$d/admin-proxy.conf" << 'ADMPROXYEOF' \
        || { warn "Could not write $d/admin-proxy.conf"; return 1; }
# Office Tools — proxy settings for the admin server (managed by deploy.sh)
proxy_http_version     1.1;
proxy_set_header       Host              $host;
proxy_set_header       X-Real-IP         $remote_addr;
proxy_set_header       X-OT-Country      $office_tools_country;
proxy_set_header       X-OT-Original-URI "";
proxy_set_header       X-Forwarded-For   "";
proxy_set_header       CF-Connecting-IP  "";
proxy_set_header       CF-IPCountry      "";
proxy_hide_header      Cache-Control;
proxy_read_timeout     30s;
proxy_intercept_errors on;
error_page 404 500 502 503 504 = @office_tools_admin_hidden;
limit_req_status       429;
ADMPROXYEOF

    if _nginx_has_auth_request; then mode="auth_request"; else mode="proxy"; fi
    {
        cat << ADMCOMMONEOF
# Office Tools — admin locations (managed by deploy.sh), mode: ${mode}
# Included in the HTTPS server block only: the admin session cookie is Secure.
# The gate route is for nginx's own subrequest; from outside it does not exist.
location = /tools-admin-api/gate {
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
    return 404;
}
# The admin server's copy of the UI is reached only through location /admin/ below, which
# adds csp-admin.conf; through this prefix it would be served without that policy.
location = /tools-admin-api/admin {
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
    return 404;
}
location ^~ /tools-admin-api/admin/ {
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
    return 404;
}
# The admin CSP here too: harmless on JSON, and it covers any HTML the API ever returns.
location ^~ /tools-admin-api/ {
    proxy_pass http://${OT_ADMIN_UPSTREAM}/;
    include ${d}/admin-proxy.conf;
    limit_req zone=office_tools_admin burst=20 nodelay;
    client_max_body_size 64k;
    include ${d}/security-headers.conf;
    include ${d}/csp-admin.conf;
    add_header Cache-Control "no-store" always;
}
location @office_tools_admin_hidden {
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
    return 404;
}
ADMCOMMONEOF
        if [[ "$mode" == "auth_request" ]]; then
            cat << ADMAUTHEOF
location = /_office_tools_admin_gate {
    internal;
    proxy_pass http://${OT_ADMIN_UPSTREAM}/gate;
    proxy_pass_request_body off;
    proxy_set_header Content-Length    "";
    proxy_http_version 1.1;
    proxy_set_header Host              \$host;
    proxy_set_header X-Real-IP         \$remote_addr;
    proxy_set_header X-OT-Country      \$office_tools_country;
    proxy_set_header X-OT-Original-URI \$request_uri;
    proxy_set_header X-Forwarded-For   "";
    proxy_set_header CF-Connecting-IP  "";
    proxy_set_header CF-IPCountry      "";
    proxy_read_timeout 10s;
}
location ^~ /admin/ {
    alias ${OT_ADMIN_UI_DIR}/;
    index index.html;
    auth_request /_office_tools_admin_gate;
    error_page 401 = @office_tools_admin_login;
    error_page 403 404 500 502 503 504 = @office_tools_admin_hidden;
    limit_req zone=office_tools_admin burst=60 nodelay;
    limit_req_status 429;
    include ${d}/security-headers.conf;
    include ${d}/csp-admin.conf;
    add_header Cache-Control "no-store" always;
}
location @office_tools_admin_login {
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
    return 302 /admin/login.html;
}
# /admin without the slash goes through the same gate, so a denied visitor gets the plain
# 404 of an unknown path. A "return" would run before auth_request, so the redirect sits
# behind try_files, which runs after it; the file named there never exists.
location = /admin {
    auth_request /_office_tools_admin_gate;
    error_page 401 = @office_tools_admin_login;
    error_page 403 404 500 502 503 504 = @office_tools_admin_hidden;
    limit_req zone=office_tools_admin burst=60 nodelay;
    limit_req_status 429;
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
    try_files /.office-tools-no-such-file @office_tools_admin_slash;
}
location @office_tools_admin_slash {
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
    return 301 /admin/;
}
ADMAUTHEOF
        else
            cat << ADMPROXYMODEEOF
# This nginx has no auth_request module: the admin server checks and serves the files.
location ^~ /admin/ {
    proxy_pass http://${OT_ADMIN_UPSTREAM}/admin/;
    include ${d}/admin-proxy.conf;
    limit_req zone=office_tools_admin burst=60 nodelay;
    include ${d}/security-headers.conf;
    include ${d}/csp-admin.conf;
    add_header Cache-Control "no-store" always;
}
# /admin without the slash: the admin server applies the gate, then redirects to /admin/.
location = /admin {
    proxy_pass http://${OT_ADMIN_UPSTREAM}/admin;
    include ${d}/admin-proxy.conf;
    limit_req zone=office_tools_admin burst=60 nodelay;
    include ${d}/security-headers.conf;
    add_header Cache-Control "no-store" always;
}
ADMPROXYMODEEOF
        fi
    } > "$d/admin.conf" || { warn "Could not write $d/admin.conf"; return 1; }
    [[ "$mode" == "auth_request" ]] \
        || warn "nginx has no auth_request module — the admin server serves the admin UI itself"
    return 0
}

# ─── http-level definitions ────────────────────────────────────────────────────
# limit_req_zone, limit_conn_zone, map and log_format are valid only in the http context,
# so they live in conf.d, which the stock nginx.conf of both Debian/Ubuntu and RHEL-family
# includes inside http {} (RHEL already loads the main vhost from there). The 00- prefix
# sorts it before office-tools.conf and office-tools-ipecho.conf, which on RHEL share this
# directory, and Debian includes conf.d/ before sites-enabled/: a vhost's access_log names
# a log_format that must already be defined when nginx reads it.
OT_NGINX_HTTP_CONF="/etc/nginx/conf.d/00-office-tools-http.conf"
OT_NGINX_ACCESS_LOG="/var/log/nginx/office-tools.access.log"

_nginx_http_conf_body() {
    cat << 'HTTPCONFEOF'
# Office Tools — http-level definitions (managed by deploy.sh)
# Every name starts with office_tools_ so nothing here can clash with another site on this
# server, and nothing here applies to a request until an Office Tools vhost refers to it.

# Per-visitor limits, used only by the /tools-api/ and /yt-api/ locations (snippets in
# /etc/nginx/office-tools/). The key is the visitor: the realip include in each Office
# Tools server block rewrites $remote_addr in the post-read phase, before the limit
# modules run. 1 MB holds about 16,000 IPv4 states.
limit_req_zone  $binary_remote_addr zone=office_tools_api:20m rate=40r/s;
limit_req_zone  $binary_remote_addr zone=office_tools_yt:5m   rate=5r/s;
limit_conn_zone $binary_remote_addr zone=office_tools_conn:20m;

# Offline library downloads (library-files.conf, on the main site and the download host):
# open connections per visitor, keyed like the reviews limit below (IPv6 cut to its /64),
# so a client cannot rotate its interface id for more parallel downloads.
limit_conn_zone $office_tools_addr_net zone=office_tools_library_conn:10m;

# Access log without query strings: nginx's predefined "combined" format with the request
# line rebuilt from $uri, which is the normalised and possibly internally rewritten path
# (a directory URL is logged as the index.html it was served from). The tool APIs and
# pages take addresses, URLs and ids in the query string. The Referer is cut at its "?"
# for the same reason; an absent Referer is logged as "-", as in "combined".
map $http_referer $office_tools_referer {
    default                             "-";
    "~^(?<office_tools_ref_path>[^?]+)" $office_tools_ref_path;
}
log_format office_tools_noquery '$remote_addr - $remote_user [$time_local] '
                                '"$request_method $uri $server_protocol" $status $body_bytes_sent '
                                '"$office_tools_referer" "$http_user_agent"';

# Admin (/admin/ and /tools-admin-api/, admin.conf): requests per visitor. The login has
# its own lockout in the admin server (5 failures per 15 min per address).
limit_req_zone  $binary_remote_addr zone=office_tools_admin:5m rate=10r/s;

# Public reviews (reviews.conf, lib/nginx_reviews.sh): POSTs per visitor. The key is empty for
# any other method and an empty key is not counted, so only POST /tools-api/api/reviews/ is limited.
# The visitor is the subscriber, not the single address: an IPv6 address is cut to its first 8 bytes
# (the /64, as the backend's limits do), or a client could rotate the interface id for a fresh
# bucket on every request. $binary_remote_addr is 4 bytes for IPv4 (kept whole) and 16 for IPv6.
map $binary_remote_addr $office_tools_addr_net {
    "~^(?s)(?<office_tools_net64>.{8})"  $office_tools_net64;
    default                              $binary_remote_addr;
}
map $request_method $office_tools_reviews_key {
    default  "";
    POST     $office_tools_addr_net;
}
limit_req_zone  $office_tools_reviews_key zone=office_tools_reviews:5m rate=20r/m;
# A review or a report is logged by the backend as keyed hashes only; the access log must not
# re-identify the author, so POSTs to the reviews are left out of it (reading is logged as usual).
map $request_method $office_tools_reviews_logged {
    default  1;
    POST     0;
}

# The visitor's country for the admin network gate, trusted ONLY when the TCP peer is a
# Cloudflare edge ($office_tools_from_cf, the geo below). The geo key is $realip_remote_addr,
# the socket address before the realip include rewrites $remote_addr. Once realip has run,
# $remote_addr is the visitor, so a geo keyed on it would test the visitor's own address and
# almost never match a Cloudflare range. Any other peer gets an empty country, which the
# admin treats as unknown.
map "$office_tools_from_cf:$http_cf_ipcountry" $office_tools_country {
    default                                    "";
    "~^1:(?<office_tools_cc>[A-Za-z0-9]{2})$"  $office_tools_cc;
}

# Cloudflare Authenticated Origin Pulls (origin-pull.conf, lib/origin_pull.sh): the log
# that proves Cloudflare presents this server's client certificate before it is enforced.
# No address, path or user agent is logged: time, whether the peer is a Cloudflare edge,
# the marker of a probe deploy.sh sent itself ("-" for every other request) and the
# verification result (last, as a FAILED reason contains spaces).
map $http_user_agent $office_tools_origin_pull_probe {
    default                                                          "-";
    "~^office-tools-origin-pull-probe/(?<office_tools_opp>[0-9a-f]{16})$"  $office_tools_opp;
}
log_format office_tools_origin_pull '$msec $office_tools_from_cf $office_tools_origin_pull_probe "$ssl_client_verify"';
HTTPCONFEOF
    printf 'geo $realip_remote_addr $office_tools_from_cf {\n    default 0;\n'
    printf '    %s 1;\n' "${OT_CF_RANGES[@]}"
    printf '}\n'
}

# Writes OT_NGINX_HTTP_CONF and confirms nginx loads it. Must succeed before a vhost that
# uses its names is written: a vhost naming an unknown log_format fails `nginx -t`.
# Returns 1 on failure, leaving the live config as it was; errexit is off when a caller
# guards it, so each step is checked here.
_nginx_write_http_conf() {
    local tmp="${OT_NGINX_HTTP_CONF}.new" dump=""
    # Not *.conf, so nginx never reads the half-written file.
    if ! _nginx_http_conf_body > "$tmp"; then
        rm -f "$tmp"
        warn "Could not write $tmp"
        return 1
    fi
    if ! mv -f "$tmp" "$OT_NGINX_HTTP_CONF"; then
        rm -f "$tmp"
        warn "Could not install $OT_NGINX_HTTP_CONF"
        return 1
    fi
    # nginx -T prints the whole config only when it passes the test, with a
    # "# configuration file <path>:" header per file read. Captured first: grep -q on
    # the pipe could end it early and fail the pipeline under pipefail.
    dump=$(nginx -T 2>/dev/null) || dump=""
    if [[ "$dump" == *"# configuration file ${OT_NGINX_HTTP_CONF}:"* ]]; then
        return 0
    fi
    # Either the config fails the test or nginx.conf does not include conf.d/*.conf.
    # Without the file, a passing test means this file was the problem: leave it out so
    # no other site's reload is blocked by it.
    rm -f "$OT_NGINX_HTTP_CONF"
    if nginx -t 2>/dev/null; then
        warn "$OT_NGINX_HTTP_CONF is not loaded by nginx.conf (no 'include /etc/nginx/conf.d/*.conf;'"
        warn "inside http {}) or fails nginx -t — removed it; the Office Tools vhost was not changed."
        return 1
    fi
    # The config fails without it too, so the failure is elsewhere (or an existing Office
    # Tools vhost needs it): put it back so this run changes nothing.
    _nginx_http_conf_body > "$OT_NGINX_HTTP_CONF" \
        || warn "Could not restore $OT_NGINX_HTTP_CONF"
    warn "nginx -t fails on this server's current config — fix that first (run: nginx -t)."
    return 1
}

# ─── Rollback when the new config fails ─────────────────────────────────────────
# The vhost writers replace the snippets, the http conf and the vhost in place and test
# afterwards. nginx keeps serving the config it has in memory when the test fails, but
# the next restart or reboot would read the broken files and take the whole site down,
# so the previous files are put back before giving up. The failed files are kept in the
# backup directory for inspection.
OT_NGINX_BACKUP=""

_nginx_backup_take() {
    local b
    b=$(mktemp -d "${TMPDIR:-/tmp}/office-tools-nginx.XXXXXX")         || { warn "Could not create a backup directory for the nginx config"; return 1; }
    if [[ -d "$OT_NGINX_SNIPPET_DIR" ]]; then
        cp -a "$OT_NGINX_SNIPPET_DIR" "$b/snippets"             || { warn "Could not back up $OT_NGINX_SNIPPET_DIR"; rm -rf "$b"; return 1; }
    fi
    if [[ -f "$OT_NGINX_HTTP_CONF" ]]; then
        cp -a "$OT_NGINX_HTTP_CONF" "$b/httpconf"             || { warn "Could not back up $OT_NGINX_HTTP_CONF"; rm -rf "$b"; return 1; }
    fi
    if [[ -f "$NGINX_CONF_PATH" ]]; then
        cp -a "$NGINX_CONF_PATH" "$b/vhost"             || { warn "Could not back up $NGINX_CONF_PATH"; rm -rf "$b"; return 1; }
    fi
    if [[ -n "${NGINX_ENABLED_PATH:-}" && -L "$NGINX_ENABLED_PATH" ]]; then
        : > "$b/enabled" || { warn "Could not write to $b"; rm -rf "$b"; return 1; }
    fi
    OT_NGINX_BACKUP="$b"
    return 0
}

_nginx_backup_drop() {
    [[ -n "$OT_NGINX_BACKUP" ]] && rm -rf "$OT_NGINX_BACKUP"
    OT_NGINX_BACKUP=""
    return 0
}

# Puts back what _nginx_backup_take saw: a file that did not exist then is removed.
_nginx_backup_restore() {
    local b="$OT_NGINX_BACKUP" rc=0
    [[ -n "$b" && -d "$b" ]] || { warn "No copy of the previous nginx config to restore"; return 1; }
    mkdir -p "$b/failed" || rc=1
    [[ -d "$OT_NGINX_SNIPPET_DIR" ]] && { cp -a "$OT_NGINX_SNIPPET_DIR" "$b/failed/snippets" || rc=1; }
    [[ -f "$NGINX_CONF_PATH" ]] && { cp -a "$NGINX_CONF_PATH" "$b/failed/vhost" || rc=1; }
    [[ -f "$OT_NGINX_HTTP_CONF" ]] && { cp -a "$OT_NGINX_HTTP_CONF" "$b/failed/httpconf" || rc=1; }

    rm -rf "${OT_NGINX_SNIPPET_DIR:?}" || { warn "Could not remove the new $OT_NGINX_SNIPPET_DIR"; rc=1; }
    if [[ -d "$b/snippets" ]]; then
        cp -a "$b/snippets" "$OT_NGINX_SNIPPET_DIR" || { warn "Could not restore $OT_NGINX_SNIPPET_DIR"; rc=1; }
    fi
    if [[ -f "$b/httpconf" ]]; then
        cp -a "$b/httpconf" "$OT_NGINX_HTTP_CONF" || { warn "Could not restore $OT_NGINX_HTTP_CONF"; rc=1; }
    else
        rm -f "$OT_NGINX_HTTP_CONF" || rc=1
    fi
    if [[ -f "$b/vhost" ]]; then
        cp -a "$b/vhost" "$NGINX_CONF_PATH" || { warn "Could not restore $NGINX_CONF_PATH"; rc=1; }
    else
        rm -f "$NGINX_CONF_PATH" || rc=1
    fi
    if [[ -n "${NGINX_ENABLED_PATH:-}" && ! -f "$b/enabled" ]]; then
        rm -f "$NGINX_ENABLED_PATH" || rc=1
    fi
    return "$rc"
}

# Restores the previous config, says whether it passes, and exits.
_nginx_rollback_die() {
    local why="$1" kept="${OT_NGINX_BACKUP:-}"
    if _nginx_backup_restore; then
        if nginx -t >/dev/null 2>&1; then
            warn "The previous nginx config was restored and passes nginx -t; nothing was reloaded."
        else
            warn "The previous nginx config was restored but fails nginx -t too — run: nginx -t"
        fi
        [[ -n "$kept" ]] && warn "The new (failed) files are kept in ${kept}/failed for inspection."
    else
        warn "Could not fully restore the previous nginx config${kept:+ (copy in ${kept})} — run: nginx -t"
    fi
    die "$why"
}

# ─── nginx config writers ──────────────────────────────────────────────────────
# Tests the new config and reloads nginx; on a failed test the previous files come back
# (_nginx_rollback_die). The stock Debian site is removed only once the test has passed.
_nginx_enable() {
    if [[ "$OS_FAMILY" == "debian" ]]; then
        ln -sf "$NGINX_CONF_PATH" "$NGINX_ENABLED_PATH"             || _nginx_rollback_die "Could not enable $NGINX_CONF_PATH"
    fi
    nginx -t 2>&1 || _nginx_rollback_die "nginx config test failed — check the new files listed above"
    if [[ "$OS_FAMILY" == "debian" ]]; then
        rm -f /etc/nginx/sites-enabled/default || warn "Could not remove /etc/nginx/sites-enabled/default"
    fi
    _nginx_backup_drop
    systemctl reload nginx || die "nginx config passed the test but the reload failed — run: systemctl status nginx"
}

write_nginx_http() {
    local domain="$1"
    _nginx_backup_take || die "Could not back up the current nginx config — nothing was changed"
    _nginx_write_snippets || _nginx_rollback_die "Could not write nginx snippets in $OT_NGINX_SNIPPET_DIR"
    _nginx_write_http_conf || _nginx_rollback_die "Could not set up $OT_NGINX_HTTP_CONF"
    cat > "$NGINX_CONF_PATH" << NGINXEOF || _nginx_rollback_die "Could not write $NGINX_CONF_PATH"
# Office Tools — managed by deploy.sh (HTTP — certbot will add SSL)
server {
    listen 80;
    listen [::]:80;
    server_name ${domain};
    server_tokens off;
    include ${OT_NGINX_SNIPPET_DIR}/realip.conf;
    # Own file and format (no query strings); format defined in ${OT_NGINX_HTTP_CONF}.
    access_log ${OT_NGINX_ACCESS_LOG} office_tools_noquery;

    # File Share's multer limit is 100 MB; the chat location below sets its own larger cap.
    client_max_body_size 110M;

    root  ${WEB_ROOT};
    index index.html;

    # Deny rules first: regex locations match in file order, so these must precede
    # every other regex location or a later one could serve a dotfile.
    location ~ /\.                           { deny all; return 404; }
    location ~ \.(env|sh|json|md|toml|log)$ { deny all; return 404; }
    location ^~ /backend/                    { deny all; return 404; }

    # SEO: strip explicit /index.html so canonical URL is always the directory
    location ~ ^(.*/)index\.html$ { return 301 \$1; }
    # SEO: strip trailing slash from .html file URLs (e.g. /pages/donate.html/)
    location ~ ^(.*\.html)/$ { return 301 \$1; }
    # SEO: enforce trailing slash on tool and page directory URLs (no file extension)
    location ~ ^(/tools/[^/.]+|/pages/[^/.]+)$ { return 301 \$uri/; }
    # Serve flat-file pages (pages/<x>.html) at their canonical directory URL /pages/<x>/
    # (donate/privacy live as pages/<x>.html but their canonical + sitemap use /pages/<x>/)
    # The locations that serve the site's own files carry its CSP; the API locations never do.
    location ~ ^/pages/([^/]+)/$ {
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        try_files /pages/\$1.html /pages/\$1/index.html =404;
    }

    # Permanently removed pages — 410 Gone de-indexes faster/cleaner than a 404.
    # Add formerly-public URLs here when a tool/page is retired.
    location = /tools/wordle/ { return 410; }
    location ^~ /auth/        { return 410; }
    location ^~ /api/         { return 410; }   # old donate/wallet backend — live API is under /tools-api/
    location ~ ^/(playlist|shorts)(/|\$) { return 410; }   # retired YouTube routes
    # The admin is served over HTTPS only (its session cookie is Secure); here it does not exist.
    location ^~ /admin/            { return 404; }
    location ^~ /tools-admin-api/  { return 404; }

    # Tool states: marker check for /tools/<id>/, the renderer, the sitemap override.
    include ${OT_NGINX_SNIPPET_DIR}/toolstate.conf;
    include ${OT_NGINX_SNIPPET_DIR}/reviews.conf;
    # Offline library: the manifest, and the files or a redirect to the download host.
    include ${OT_NGINX_SNIPPET_DIR}/library.conf;

    location / {
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        try_files \$uri/index.html \$uri \$uri.html =404;
    }

    # File Drop signaling — WebSocket upgrade (exact match wins over ^~ /tools-api/)
    location = /tools-api/drop-ws {
        proxy_pass            http://127.0.0.1:3001/drop-ws;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Upgrade           \$http_upgrade;
        proxy_set_header      Connection        "upgrade";
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_read_timeout    1h;
        proxy_send_timeout    1h;
    }
    # Chat Room signaling — WebSocket upgrade (exact match wins over ^~ /tools-api/)
    location = /tools-api/chat-ws {
        proxy_pass            http://127.0.0.1:3001/chat-ws;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Upgrade           \$http_upgrade;
        proxy_set_header      Connection        "upgrade";
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_read_timeout    1h;
        proxy_send_timeout    1h;
    }
    # Screen Share signaling — WebSocket upgrade (exact match wins over ^~ /tools-api/)
    location = /tools-api/share-ws {
        proxy_pass            http://127.0.0.1:3001/share-ws;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Upgrade           \$http_upgrade;
        proxy_set_header      Connection        "upgrade";
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_read_timeout    1h;
        proxy_send_timeout    1h;
    }
    # Chat Room file uploads/downloads — up to 2 GB, long timeout for slow links
    # (longer prefix wins over ^~ /tools-api/; streamed, unbuffered)
    location ^~ /tools-api/api/chat/ {
        proxy_pass            http://127.0.0.1:3001/api/chat/;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
        client_max_body_size    2200M;
        proxy_read_timeout      3600s;
        proxy_send_timeout      3600s;
        proxy_request_buffering off;
        proxy_buffering         off;
    }
    # Internet Speed Test: 32 MiB bodies, streamed both ways, never compressed, not logged
    # (longer prefix wins over ^~ /tools-api/)
    location ^~ /tools-api/api/speed/ {
        proxy_pass            http://127.0.0.1:3001/api/speed/;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
        client_max_body_size    40m;
        gzip                    off;
        access_log              off;
        proxy_read_timeout      60s;
        proxy_send_timeout      60s;
        proxy_request_buffering off;
        proxy_buffering         off;
    }
    location ^~ /tools-api/ {
        proxy_pass            http://127.0.0.1:3001/;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
        proxy_read_timeout    600s;
        proxy_send_timeout    600s;
        proxy_request_buffering off;
        proxy_buffering         off;
    }
    # YouTube Downloader: /yt-api/ → backend queue (snippet written by _nginx_write_yt_snippet).
    include ${OT_NGINX_SNIPPET_DIR}/yt-api.conf;
}
NGINXEOF
    _nginx_enable
    success "nginx HTTP config written for ${domain}"
}

write_nginx_https() {
    local domain="$1"
    local ssl_cert="/etc/letsencrypt/live/${domain}/fullchain.pem"
    local ssl_key="/etc/letsencrypt/live/${domain}/privkey.pem"

    # The origin-pull CA and client certificate exist from the first HTTPS write on, so
    # the Cloudflare step needs nothing else; the mode stays off until the operator acts.
    aop_ensure_certs || warn "Origin-pull certificate not created — Option 6 → l can retry."
    _nginx_backup_take || die "Could not back up the current nginx config — nothing was changed"
    _nginx_write_snippets || _nginx_rollback_die "Could not write nginx snippets in $OT_NGINX_SNIPPET_DIR"
    _nginx_write_http_conf || _nginx_rollback_die "Could not set up $OT_NGINX_HTTP_CONF"
    cat > "$NGINX_CONF_PATH" << NGINXEOF || _nginx_rollback_die "Could not write $NGINX_CONF_PATH"
# Office Tools — managed by deploy.sh

server {
    listen 80;
    listen [::]:80;
    server_name ${domain};
    server_tokens off;
    access_log ${OT_NGINX_ACCESS_LOG} office_tools_noquery;
    return 301 https://\$host\$request_uri;
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name ${domain};
    server_tokens off;
    include ${OT_NGINX_SNIPPET_DIR}/realip.conf;
    # Own file and format (no query strings); format defined in ${OT_NGINX_HTTP_CONF}.
    access_log ${OT_NGINX_ACCESS_LOG} office_tools_noquery;

    ssl_certificate     ${ssl_cert};
    ssl_certificate_key ${ssl_key};
    ssl_protocols             TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_session_cache   shared:SSL:10m;
    ssl_session_timeout 1d;
    ssl_session_tickets off;
    # Cloudflare Authenticated Origin Pulls: off, log or enforce (Option 6 → l).
    include ${OT_NGINX_SNIPPET_DIR}/origin-pull.conf;

    include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;

    gzip on; gzip_vary on;
    gzip_types text/plain text/css text/javascript application/javascript application/json application/wasm image/svg+xml;
    gzip_min_length 1024;

    # File Share's multer limit is 100 MB; the chat location below sets its own larger cap.
    client_max_body_size 110M;

    root  ${WEB_ROOT};
    index index.html;

    # Deny rules first: regex locations match in file order, so these must precede
    # every other regex location (the static-asset one included) or a later one could
    # serve a dotfile.
    location ~ /\.                           { deny all; return 404; }
    location ~ \.(env|sh|json|md|toml|log)$ { deny all; return 404; }
    location ^~ /backend/                    { deny all; return 404; }

    # SEO: strip explicit /index.html so canonical URL is always the directory
    location ~ ^(.*/)index\.html$ { return 301 \$1; }
    # SEO: strip trailing slash from .html file URLs (e.g. /pages/donate.html/)
    location ~ ^(.*\.html)/$ { return 301 \$1; }
    # SEO: enforce trailing slash on tool and page directory URLs (no file extension)
    location ~ ^(/tools/[^/.]+|/pages/[^/.]+)$ { return 301 \$uri/; }
    # Serve flat-file pages (pages/<x>.html) at their canonical directory URL /pages/<x>/
    # (donate/privacy live as pages/<x>.html but their canonical + sitemap use /pages/<x>/)
    # The locations that serve the site's own files carry its CSP; the API locations never
    # do. A location with its own add_header inherits none, so each one re-includes
    # security-headers.conf; the API locations inherit the server-level copy unchanged.
    location ~ ^/pages/([^/]+)/$ {
        include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        try_files /pages/\$1.html /pages/\$1/index.html =404;
    }

    # Permanently removed pages — 410 Gone de-indexes faster/cleaner than a 404.
    # Add formerly-public URLs here when a tool/page is retired.
    location = /tools/wordle/ { return 410; }
    location ^~ /auth/        { return 410; }
    location ^~ /api/         { return 410; }   # old donate/wallet backend — live API is under /tools-api/
    location ~ ^/(playlist|shorts)(/|\$) { return 410; }   # retired YouTube routes

    # Admin UI (/admin/) and admin API (/tools-admin-api/), gated by the admin server.
    include ${OT_NGINX_SNIPPET_DIR}/admin.conf;

    # Tool states: marker check for /tools/<id>/, the renderer, the sitemap override.
    include ${OT_NGINX_SNIPPET_DIR}/toolstate.conf;
    include ${OT_NGINX_SNIPPET_DIR}/reviews.conf;
    # Offline library: the manifest, and the files or a redirect to the download host.
    include ${OT_NGINX_SNIPPET_DIR}/library.conf;

    location / {
        include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        try_files \$uri/index.html \$uri \$uri.html =404;
    }

    # The shared scripts are unversioned (every page loads ../../js/common.js, which in turn
    # loads js/tool-state.js by name), so a long-cached copy would keep serving an old one
    # after a deploy: always revalidate. A site script that common.js loads by name needs
    # its own block here. Exact-match locations win over the static-asset regex below.
    location = /js/common.js {
        include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        add_header Cache-Control "no-cache";
    }
    location = /js/config.js {
        include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        add_header Cache-Control "no-cache";
    }
    location = /js/tool-state.js {
        include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        add_header Cache-Control "no-cache";
    }
    # The ratings widget: reviews.js is loaded by name from common.js, and it loads its own
    # form, solver and stylesheet by name. The solver runs as a Web Worker from the site's own
    # origin, which csp-static.conf does not restrict (it sets no script-src or worker-src).
    # css/style.css is here too: every page links it by name, so a changed rule (badge styles)
    # must reach returning visitors on the next load, not after the 7-day cache below.
    location ~ ^/(?:js/(?:reviews|reviews-form|reviews-guard|reviews-ld|pow-worker)\.js|css/(?:reviews|style)\.css)$ {
        include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        add_header Cache-Control "no-cache";
    }

    location ~* \.(css|js|png|jpg|jpeg|gif|ico|svg|woff2|woff)$ {
        expires 7d;
        include ${OT_NGINX_SNIPPET_DIR}/security-headers.conf;
        include ${OT_NGINX_SNIPPET_DIR}/csp-static.conf;
        add_header Cache-Control "public, immutable";
    }

    # File Drop signaling — WebSocket upgrade (exact match wins over ^~ /tools-api/)
    location = /tools-api/drop-ws {
        proxy_pass            http://127.0.0.1:3001/drop-ws;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Upgrade           \$http_upgrade;
        proxy_set_header      Connection        "upgrade";
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_read_timeout    1h;
        proxy_send_timeout    1h;
    }
    # Chat Room signaling — WebSocket upgrade (exact match wins over ^~ /tools-api/)
    location = /tools-api/chat-ws {
        proxy_pass            http://127.0.0.1:3001/chat-ws;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Upgrade           \$http_upgrade;
        proxy_set_header      Connection        "upgrade";
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_read_timeout    1h;
        proxy_send_timeout    1h;
    }
    # Screen Share signaling — WebSocket upgrade (exact match wins over ^~ /tools-api/)
    location = /tools-api/share-ws {
        proxy_pass            http://127.0.0.1:3001/share-ws;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Upgrade           \$http_upgrade;
        proxy_set_header      Connection        "upgrade";
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_read_timeout    1h;
        proxy_send_timeout    1h;
    }
    # Chat Room file uploads/downloads — up to 2 GB, long timeout for slow links
    # (longer prefix wins over ^~ /tools-api/; streamed, unbuffered)
    location ^~ /tools-api/api/chat/ {
        proxy_pass            http://127.0.0.1:3001/api/chat/;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
        client_max_body_size    2200M;
        proxy_read_timeout      3600s;
        proxy_send_timeout      3600s;
        proxy_request_buffering off;
        proxy_buffering         off;
    }
    # Internet Speed Test: 32 MiB bodies, streamed both ways, never compressed, not logged
    # (longer prefix wins over ^~ /tools-api/)
    location ^~ /tools-api/api/speed/ {
        proxy_pass            http://127.0.0.1:3001/api/speed/;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
        client_max_body_size    40m;
        gzip                    off;
        access_log              off;
        proxy_read_timeout      60s;
        proxy_send_timeout      60s;
        proxy_request_buffering off;
        proxy_buffering         off;
    }
    location ^~ /tools-api/ {
        proxy_pass            http://127.0.0.1:3001/;
        include               ${OT_NGINX_SNIPPET_DIR}/limits-tools-api.conf;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
        proxy_read_timeout    600s;
        proxy_send_timeout    600s;
        proxy_request_buffering off;
        proxy_buffering         off;
    }
    # YouTube Downloader: /yt-api/ → backend queue (snippet written by _nginx_write_yt_snippet).
    include ${OT_NGINX_SNIPPET_DIR}/yt-api.conf;
}
NGINXEOF
    _nginx_enable
    success "nginx HTTPS config hardened for ${domain}"
}

get_ssl() {
    local domain="$1" email="$2"
    section "Getting Let's Encrypt SSL for ${domain}"
    echo -e "  ${DIM}[i] Cloudflare users: if certificate generation fails, try setting your${RESET}"
    echo -e "  ${DIM}    DNS record to ${BOLD}DNS only${RESET}${DIM} (grey cloud) and re-run. You can re-enable${RESET}"
    echo -e "  ${DIM}    proxying after the certificate is issued.${RESET}"
    echo ""
    certbot --nginx -d "$domain" \
        --non-interactive --agree-tos \
        -m "$email" --redirect
    success "SSL certificate issued"
}

# ─── IP-echo subdomains (ip4. / ip6.) — Option-2 "both v4+v6" feature ───────────
# Two family-pinned hostnames let a browser learn BOTH its IPv4 and IPv6 by fetching
# each one: ip4.<apex> must be A-only DNS, ip6.<apex> AAAA-only. A single hostname
# can never return both (one connection = one family), so this is the only real way.
# Kept in an ISOLATED conf file with BEST-EFFORT certbot: any failure here warns and
# returns 0 — it can never break the main site or fail the deploy.

# Derive the apex (last two labels) so tools.grin.money → grin.money → ip4.grin.money.
# Good for single-label TLDs (.com/.money/.io); set the hosts by hand for .co.uk etc.
_ipecho_apex() { echo "$1" | awk -F. '{ if (NF>=2) print $(NF-1)"."$NF; else print $0 }'; }

_ipecho_conf_path() {
    if [[ "$OS_FAMILY" == "debian" ]]; then
        echo "/etc/nginx/sites-available/office-tools-ipecho"
    else
        echo "/etc/nginx/conf.d/office-tools-ipecho.conf"
    fi
}

setup_ip_echo() {
    local domain="$1" email="$2"
    local apex h4 h6 conf
    apex="$(_ipecho_apex "$domain")"
    h4="ip4.${apex}"; h6="ip6.${apex}"
    conf="$(_ipecho_conf_path)"

    section "IP-echo subdomains — ${h4} / ${h6} (best-effort)"

    _nginx_write_snippets || { warn "IP-echo skipped — nginx snippets could not be written"; return 0; }

    # Two SEPARATE server blocks + two SEPARATE certs on purpose: if the server has no
    # public IPv6, ip6's cert can't validate — decoupling keeps ip4 working regardless.
    # HTTP-only first so certbot can validate + inject SSL (avoids the cert chicken-and-egg).
    cat > "$conf" << IPEOF
# Office Tools — IP-echo subdomains (managed by deploy.sh)
# ip4.<apex> = A-only DNS, ip6.<apex> = AAAA-only → each forces one family so a
# browser can read BOTH addresses. Every path returns the caller's IP via backend /ip
# (query strings like ?format=json pass through). Open CORS comes from the backend.
server {
    listen 80;
    listen [::]:80;
    server_name ${h4};
    server_tokens off;
    include ${OT_NGINX_SNIPPET_DIR}/realip.conf;
    location / {
        proxy_pass            http://127.0.0.1:3001/ip;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
    }
}
server {
    listen 80;
    listen [::]:80;
    server_name ${h6};
    server_tokens off;
    include ${OT_NGINX_SNIPPET_DIR}/realip.conf;
    location / {
        proxy_pass            http://127.0.0.1:3001/ip;
        proxy_http_version    1.1;
        proxy_set_header      Host              \$host;
        proxy_set_header      X-Real-IP         \$remote_addr;
        proxy_set_header      X-Forwarded-For   \$remote_addr;
        proxy_set_header      CF-Connecting-IP  "";
        proxy_set_header      X-Forwarded-Proto \$scheme;
    }
}
IPEOF

    [[ "$OS_FAMILY" == "debian" ]] && ln -sf "$conf" "/etc/nginx/sites-enabled/office-tools-ipecho"

    if ! nginx -t 2>/dev/null; then
        warn "IP-echo nginx test failed — removing its conf, main site untouched. (check $conf)"
        rm -f "$conf"
        [[ "$OS_FAMILY" == "debian" ]] && rm -f "/etc/nginx/sites-enabled/office-tools-ipecho"
        return 0
    fi
    systemctl reload nginx

    # Independent certs — ip4 needs its A record live; ip6 needs a working public IPv6 (AAAA).
    if certbot --nginx -d "$h4" --non-interactive --agree-tos -m "$email" --redirect; then
        success "IPv4 host live: https://${h4}"
    else
        warn "certbot could not issue ${h4} — DNS for ip4. not propagated yet. Re-run Option 2 later."
    fi
    if certbot --nginx -d "$h6" --non-interactive --agree-tos -m "$email" --redirect; then
        success "IPv6 host live: https://${h6}"
    else
        warn "certbot could not issue ${h6} — no public IPv6 on this server, or ip6. AAAA not propagated."
        warn "ip4 still works; the 'Both at once' card will show ipv6:null until ip6. has a cert."
    fi
}

remove_ip_echo() {
    local conf; conf="$(_ipecho_conf_path)"
    [[ -e "$conf" ]] || return 0
    local apex h4 h6
    apex="$(_ipecho_apex "${1:-$DOMAIN}")"; h4="ip4.${apex}"; h6="ip6.${apex}"
    rm -f "$conf"
    [[ "$OS_FAMILY" == "debian" ]] && rm -f "/etc/nginx/sites-enabled/office-tools-ipecho"
    certbot delete --cert-name "$h4" --non-interactive 2>/dev/null || true
    certbot delete --cert-name "$h6" --non-interactive 2>/dev/null || true
    nginx -t 2>/dev/null && systemctl reload nginx || true
    success "IP-echo subdomains removed (${h4} / ${h6})"
}


