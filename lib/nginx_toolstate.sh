# =============================================================================
# Office Tools — nginx side of the tool states (live / maintenance / paused / hidden / retired)
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# The backend decides a tool's state (backend/lib/tool-state.js); nginx only has to know
# WHETHER a tool is live, and learns that without a reload: the admin server keeps a
# marker file ${OT_TOOLSTATE_DIR}/<tool id> while the tool is not live (deploy runs
# `cli.js sync-tool-state`, which also hides every draft tool).
#
#   /tools/<id>/       marker → the backend's renderer (/internal/tool-page/<id>), which
#                      answers 200 / 503 + Retry-After / 301 / 200 + noindex; no marker →
#                      the static page. Checked before try_files, so a retired tool keeps
#                      redirecting after its folder is deleted.
#   /tools/<id>/<x>    marker → 404 (a tool's own files are never served while it is not
#                      live, so a draft's code stays private); no marker → the file.
#   /sitemap.xml       ${OT_TOOLSTATE_DIR}/sitemap.xml (the static sitemap minus hidden and
#                      retired tools) when it exists, else the static file.
#   /tools-api/internal/  404: the renderer is reachable only through the named location,
#                      which adds the X-OT-Internal secret (internal-secret.conf, root 0600).
#
# Written to toolstate.conf and included in each Office Tools server block after the SEO
# redirects (…/index.html, missing trailing slash) and before `location /` and the
# static-asset regex: regex locations match in file order. The 418 is internal: it exists
# only between the marker test and error_page, inside these locations.
#
# The renderer's pages carry the site's headers and CSP like the static pages they replace.
# A backend that is down or answers 404/5xx gives a plain 503 + Retry-After, never a 404
# for an indexed URL and never the static page of a tool that is meant to be hidden.
OT_TOOLSTATE_UPSTREAM="127.0.0.1:3001"

# The proxy_set_header line with OT_INTERNAL_SECRET from the backend .env. Before the backend
# is installed there is no secret yet: the header is then sent empty (nginx omits it) and
# admin_service_provision fills it in once the secret exists. No marker can exist before
# then, since only the backend writes them.
_nginx_toolstate_secret_conf() {
    local v=""
    [[ -f "${BACKEND_DIR:-}/.env" ]] && v="$(_admin_env_value "$BACKEND_DIR/.env" OT_INTERNAL_SECRET)"
    printf '%s\n' '# Office Tools — secret header for the tool-state renderer (managed by deploy.sh)' \
        '# From OT_INTERNAL_SECRET in the backend .env; root-only, like the .env itself.'
    if [[ "$v" =~ ^[A-Za-z0-9_-]{32,256}$ ]]; then
        printf 'proxy_set_header X-OT-Internal "%s";\n' "$v"
    else
        printf '%s\n' '# OT_INTERNAL_SECRET is not set yet (the backend is not installed).' \
            'proxy_set_header X-OT-Internal "";'
    fi
}

# Writes internal-secret.conf (0600: nginx's master process reads its config as root).
_nginx_write_toolstate_secret() {
    local f="$OT_NGINX_SNIPPET_DIR/internal-secret.conf" tmp
    tmp="$OT_NGINX_SNIPPET_DIR/.internal-secret.conf.new"
    ( umask 077 && _nginx_toolstate_secret_conf > "$tmp" ) \
        || { rm -f "$tmp"; warn "Could not write $tmp"; return 1; }
    mv -f "$tmp" "$f" || { rm -f "$tmp"; warn "Could not install $f"; return 1; }
    return 0
}

_nginx_write_toolstate_snippets() {
    local d="$OT_NGINX_SNIPPET_DIR" sd="${OT_TOOLSTATE_DIR:-}"
    [[ "$sd" == /?* ]] || { warn "OT_TOOLSTATE_DIR is not set — tool-state locations not written"; return 1; }
    [[ "${WEB_ROOT:-}" == /?* ]] || { warn "WEB_ROOT is not set — tool-state locations not written"; return 1; }
    _nginx_write_toolstate_secret || return 1
    cat > "$d/toolstate.conf" << TOOLSTATEEOF \
        || { warn "Could not write $d/toolstate.conf"; return 1; }
# Office Tools — tool states (managed by deploy.sh; lib/nginx_toolstate.sh explains them)
# Markers: ${sd}/<tool id>, written by the admin server while a tool is not live.
location ^~ /tools-api/internal/ {
    return 404;
}
location ~ ^/tools/(?<office_tools_tool>[a-z0-9-]+)/\$ {
    if (-f ${sd}/\$office_tools_tool) { return 418; }
    error_page 418 = @office_tools_tool_state;
    # Lets the named location's own error_page (backend down → 503) apply after this one:
    # nginx reads the setting from the location of the FIRST error_page.
    recursive_error_pages on;
    include ${d}/security-headers.conf;
    include ${d}/csp-static.conf;
    try_files \$uri/index.html \$uri \$uri.html =404;
}
location ~ ^/tools/(?<office_tools_tool>[a-z0-9-]+)/. {
    if (-f ${sd}/\$office_tools_tool) { return 404; }
    include ${d}/security-headers.conf;
    include ${d}/csp-static.conf;
    try_files \$uri/index.html \$uri \$uri.html =404;
}
location @office_tools_tool_state {
    proxy_pass http://${OT_TOOLSTATE_UPSTREAM}/internal/tool-page/\$office_tools_tool;
    proxy_method GET;
    proxy_pass_request_body off;
    proxy_set_header Content-Length   "";
    proxy_http_version 1.1;
    proxy_set_header Host             \$host;
    proxy_set_header X-Real-IP        \$remote_addr;
    proxy_set_header X-Forwarded-For  "";
    proxy_set_header CF-Connecting-IP "";
    include ${d}/internal-secret.conf;
    proxy_hide_header X-Powered-By;
    proxy_read_timeout 15s;
    proxy_intercept_errors on;
    error_page 404 500 502 504 = @office_tools_tool_down;
    include ${d}/security-headers.conf;
    include ${d}/csp-static.conf;
}
location @office_tools_tool_down {
    include ${d}/security-headers.conf;
    include ${d}/csp-static.conf;
    add_header Retry-After   "120"      always;
    add_header Cache-Control "no-store" always;
    return 503;
}
location = /sitemap.xml {
    root ${sd};
    try_files /sitemap.xml @office_tools_sitemap_static;
    include ${d}/security-headers.conf;
    include ${d}/csp-static.conf;
}
location @office_tools_sitemap_static {
    root ${WEB_ROOT};
    try_files /sitemap.xml =404;
    include ${d}/security-headers.conf;
    include ${d}/csp-static.conf;
}
TOOLSTATEEOF
    return 0
}

# Called by admin_service_provision once the secret exists: rewrites internal-secret.conf if
# it differs and reloads nginx, putting the old file back when the test fails. Skipped when
# the vhost has never been written (the vhost writer writes the file itself).
nginx_toolstate_apply_secret() {
    local f="$OT_NGINX_SNIPPET_DIR/internal-secret.conf" old="" new
    [[ -f "$OT_NGINX_SNIPPET_DIR/toolstate.conf" ]] || return 0
    command -v nginx >/dev/null 2>&1 || return 0
    new="$(_nginx_toolstate_secret_conf)" || { warn "Could not build the tool-state secret header"; return 1; }
    [[ -f "$f" ]] && old="$(cat "$f")"
    [[ "$old" == "$new" ]] && return 0
    _nginx_write_toolstate_secret || return 1
    if ! nginx -t >/dev/null 2>&1; then
        if [[ -n "$old" ]]; then
            ( umask 077 && printf '%s\n' "$old" > "$f" ) || warn "Could not restore $f"
        fi
        warn "nginx -t failed with the new tool-state secret — previous file kept (run: nginx -t)"
        return 1
    fi
    systemctl reload nginx || { warn "nginx reload failed — run: systemctl status nginx"; return 1; }
    info "nginx now sends the tool-state renderer its secret"
    return 0
}

# ─── Self-test (after the API has been (re)started) ─────────────────────────────
# A renderer that does not get the secret it expects answers 404, which nginx turns into
# a 503 for EVERY paused, hidden or retired tool, indefinitely (a long 503 gets pages
# dropped from the index). Nothing else shows it, so a deploy checks both halves:
#   1. internal-secret.conf (what nginx will send) holds the secret of the backend .env;
#   2. the running API accepts that secret: its renderer answers {error:'no_page'} to an
#      id no tool has, where a rejected secret answers {error:'not_found'}.
# Say so loudly and return 1 when either fails; the admin's Tools page shows the second
# one as a banner afterwards. Skipped until the vhost has the tool-state locations.
_toolstate_selftest_fail() {
    warn "TOOL STATES ARE NOT WORKING: $1"
    warn "Until this is fixed every paused, hidden or retired tool answers 503 instead of its page."
    warn "Run Option 5 again; if it persists: check OT_INTERNAL_SECRET in $BACKEND_DIR/.env, then 'nginx -t' and 'systemctl restart office-tools-api'."
    return 1
}

nginx_toolstate_selftest() {
    local envf="${BACKEND_DIR:-}/.env" secret conf port out code body n
    [[ -f "${OT_NGINX_SNIPPET_DIR:-}/toolstate.conf" ]] || return 0
    secret="$(_admin_env_value "$envf" OT_INTERNAL_SECRET)"
    if [[ ! "$secret" =~ ^[A-Za-z0-9_-]{32,256}$ ]]; then
        _toolstate_selftest_fail "OT_INTERNAL_SECRET is missing or malformed in $envf"
        return 1
    fi
    conf="$OT_NGINX_SNIPPET_DIR/internal-secret.conf"
    if ! grep -qF "proxy_set_header X-OT-Internal \"${secret}\";" "$conf" 2>/dev/null; then
        _toolstate_selftest_fail "nginx is not sending the backend's secret ($conf does not hold it)"
        return 1
    fi
    command -v curl >/dev/null 2>&1 || { warn "curl not found — the tool-state renderer was not tested"; return 0; }
    port="$(_admin_env_value "$envf" PORT)"
    [[ "$port" =~ ^[0-9]{2,5}$ ]] || port=3001
    # The API may still be starting: up to ~10 s.
    for n in 1 2 3 4 5 6 7 8 9 10; do
        out="$(curl -s --max-time 3 -w '\n%{http_code}' -H "X-OT-Internal: ${secret}" \
            "http://127.0.0.1:${port}/internal/tool-page/ot-health-probe" 2>/dev/null)" || out=""
        code="${out##*$'\n'}"
        body="${out%$'\n'*}"
        if [[ "$code" == "404" && "$body" == *'"no_page"'* ]]; then
            success "Tool-state renderer answers with the shared secret"
            return 0
        fi
        if [[ "$code" == "404" ]]; then
            _toolstate_selftest_fail "the API on 127.0.0.1:${port} rejects the tool-state secret (it was started before the secret existed, or its environment differs)"
            return 1
        fi
        sleep 1
    done
    _toolstate_selftest_fail "the API on 127.0.0.1:${port} did not answer the renderer probe"
    return 1
}
