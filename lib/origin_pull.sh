# =============================================================================
# Office Tools — Cloudflare Authenticated Origin Pulls with the operator's own certificate
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# ─── Why ───────────────────────────────────────────────────────────────────────
# realip.conf believes CF-Connecting-IP (and the admin gate believes CF-IPCountry) from
# any Cloudflare edge address. Any Cloudflare customer can route traffic through those
# edges to this server's public address, and a Worker on their zone chooses the
# CF-Connecting-IP the origin receives (Cloudflare's HTTP header reference says so). The
# per-address lockouts, the admin network gate and every per-visitor limit would then key
# on an address the attacker picked.
#
# Zone-level Authenticated Origin Pulls with OUR certificate closes that: Cloudflare
# presents a client certificate signed by a CA only this server holds, and only for the
# operator's zone. Cloudflare's shared origin-pull certificate would not do: every
# Cloudflare customer presents that one.
#
# Three modes, stored in OT_AOP_MODE_FILE and rendered into the origin-pull.conf snippet
# that the HTTPS server block includes:
#   off      no client certificate is requested (the default)
#   log      the certificate is requested and checked but not required; every request is
#            logged to OT_AOP_LOG with the result, so enforcement can be proven safe (one
#            exception, nginx's own: an EXPIRED client certificate gets a 400)
#   enforce  as log, plus a request whose certificate did not verify is closed (444).
#            This covers the whole vhost, so X-Real-IP (admin gate, lockouts, every
#            per-visitor key) comes only from traffic that passed the operator's zone.
# Enforcing before Cloudflare presents the certificate takes the WHOLE site offline, so
# "enforce" first proves Cloudflare presents it, re-checks right after switching and
# falls back to "log" by itself when the check fails. Break-glass over SSH, one step:
#   sudo bash deploy.sh --aop-off
#
# Cloudflare API (developers.cloudflare.com/api/resources/origin_tls_client_auth/):
#   GET  /zones/{zone_id}/origin_tls_client_auth            list zone-level certificates
#   POST /zones/{zone_id}/origin_tls_client_auth            upload {certificate, private_key}
#   GET  /zones/{zone_id}/origin_tls_client_auth/settings   {enabled}
#   PUT  /zones/{zone_id}/origin_tls_client_auth/settings   {"enabled": true}
# The token needs Zone → SSL and Certificates → Edit for the zone.

OT_AOP_DIR="/etc/office-tools/origin-pull"   # root 0700: the CA and the client key pair
OT_AOP_MODE_FILE="${OT_AOP_DIR}/mode"
OT_AOP_LOG="/var/log/nginx/office-tools.origin-pull.log"
OT_AOP_CF_API="https://api.cloudflare.com/client/v4"
# The client certificate outlives any deploy cycle on purpose: when it expires, Cloudflare
# presents an expired certificate and enforcement refuses every request.
OT_AOP_CA_DAYS=7300
OT_AOP_CLIENT_DAYS=3650

_aop_snippet()   { printf '%s/origin-pull.conf' "$OT_NGINX_SNIPPET_DIR"; }
_aop_nginx_ca()  { printf '%s/origin-pull-ca.crt' "$OT_NGINX_SNIPPET_DIR"; }

_aop_mode() {
    local m=""
    [[ -f "$OT_AOP_MODE_FILE" ]] && m=$(head -n1 "$OT_AOP_MODE_FILE" 2>/dev/null)
    case "$m" in log|enforce) printf '%s' "$m" ;; *) printf 'off' ;; esac
}

_aop_write_mode() {
    local tmp="${OT_AOP_MODE_FILE}.new"
    mkdir -p "$OT_AOP_DIR" && chmod 700 "$OT_AOP_DIR" || { warn "Could not create $OT_AOP_DIR"; return 1; }
    printf '%s\n' "$1" > "$tmp" || { rm -f "$tmp"; warn "Could not write $tmp"; return 1; }
    mv -f "$tmp" "$OT_AOP_MODE_FILE" || { rm -f "$tmp"; warn "Could not write $OT_AOP_MODE_FILE"; return 1; }
    return 0
}

# ─── Certificates ──────────────────────────────────────────────────────────────
# Creates the CA and the client certificate once. An existing set is never replaced: a new
# CA would invalidate the certificate Cloudflare holds and, when enforced, close the site.
aop_ensure_certs() {
    local d="$OT_AOP_DIR" t
    if [[ -f "$d/ca.crt" && -f "$d/client.crt" && -f "$d/client.key" ]]; then
        return 0
    fi
    if [[ -f "$d/ca.crt" || -f "$d/client.crt" ]]; then
        warn "$d holds part of an origin-pull certificate set — left as it is; fix or remove it by hand."
        return 1
    fi
    command -v openssl >/dev/null 2>&1 || { warn "openssl not found — origin-pull certificate not created"; return 1; }
    mkdir -p "$d" && chmod 700 "$d" || { warn "Could not create $d"; return 1; }
    t=$(mktemp -d "$d/.new.XXXXXX") || { warn "Could not create a work directory in $d"; return 1; }
    # Every step chained with &&: errexit does not apply inside an if condition.
    if ! (
        umask 077 && cd "$t" \
        && printf '%s\n' 'basicConstraints=critical,CA:FALSE' \
            'keyUsage=critical,digitalSignature,keyEncipherment' 'extendedKeyUsage=clientAuth' > client.ext \
        && openssl genrsa -out ca.key 4096 2>/dev/null \
        && openssl req -x509 -new -key ca.key -sha256 -days "$OT_AOP_CA_DAYS" \
            -subj "/O=Office Tools/CN=Office Tools origin-pull CA" \
            -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
            -out ca.crt \
        && openssl genrsa -out client.key 2048 2>/dev/null \
        && openssl req -new -key client.key -subj "/O=Office Tools/CN=Office Tools origin-pull client" -out client.csr \
        && openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -set_serial "0x$(openssl rand -hex 16)" \
            -days "$OT_AOP_CLIENT_DAYS" -sha256 -extfile client.ext -out client.crt 2>/dev/null \
        && openssl verify -CAfile ca.crt -purpose sslclient client.crt >/dev/null \
        && chmod 644 ca.crt client.crt \
        && mv -f ca.key ca.crt client.key client.crt "$d/"
    ); then
        rm -rf "$t"
        warn "Could not create the origin-pull certificate in $d"
        return 1
    fi
    rm -rf "$t"
    success "Origin-pull CA and client certificate created in $d (never rotated automatically)"
    return 0
}

# ─── nginx snippet ─────────────────────────────────────────────────────────────
# Written by _nginx_write_snippets (lib/nginx.sh) on every vhost write, from the stored
# mode. Without a CA the snippet is written as "off" and says why, so a missing file can
# never fail nginx -t and block the deploy.
_nginx_write_origin_pull_snippet() {
    local mode ca snip
    mode="$(_aop_mode)"; ca="$(_aop_nginx_ca)"; snip="$(_aop_snippet)"
    if [[ "$mode" != "off" && ! -f "$OT_AOP_DIR/ca.crt" ]]; then
        warn "Origin pulls are set to '$mode' but $OT_AOP_DIR/ca.crt is missing — written as off."
        mode="off"
    fi
    if [[ "$mode" != "off" ]]; then
        install -m 644 "$OT_AOP_DIR/ca.crt" "$ca" || { warn "Could not install $ca"; return 1; }
    fi
    {
        printf '%s\n' "# Office Tools — Cloudflare Authenticated Origin Pulls (managed by deploy.sh), mode: ${mode}" \
            '# Included in the HTTPS server block. Change it with deploy.sh Option 6 → l, never by hand:' \
            '# the next deploy rewrites it from /etc/office-tools/origin-pull/mode.'
        if [[ "$mode" == "off" ]]; then
            printf '%s\n' '# No client certificate is requested.'
        else
            # optional_no_ca, not optional: with optional, a certificate from any other CA
            # (Cloudflare's shared origin-pull certificate when only the global toggle is
            # on, another zone's own certificate) makes nginx answer 400 to the request
            # itself, so "log" would already refuse traffic. With optional_no_ca such a
            # request is served and $ssl_client_verify still reads FAILED:<reason>; only
            # a certificate signed by this CA reads SUCCESS. An EXPIRED certificate is
            # still a 400 in either mode, hence the long client certificate lifetime.
            printf 'ssl_client_certificate %s;\n' "$ca"
            printf '%s\n' 'ssl_verify_client      optional_no_ca;' 'ssl_verify_depth       1;'
            printf 'access_log %s office_tools_origin_pull;\n' "$OT_AOP_LOG"
        fi
        if [[ "$mode" == "enforce" ]]; then
            printf '%s\n' '# Only a request carrying the certificate Cloudflare presents for this zone is served;' \
                '# anything else (another zone, a direct caller) gets its connection closed.' \
                'if ($ssl_client_verify != "SUCCESS") { return 444; }'
        fi
    } > "$snip" || { warn "Could not write $snip"; return 1; }
    return 0
}

# Switches the mode: snippet rewritten, nginx -t, reload. On any failure the previous
# snippet and mode come back and nginx is not reloaded.
_aop_apply_mode() {
    local want="$1" old snip bak
    old="$(_aop_mode)"; snip="$(_aop_snippet)"; bak="${snip}.prev"
    [[ -d "$OT_NGINX_SNIPPET_DIR" ]] || { warn "$OT_NGINX_SNIPPET_DIR not found — run Option 5 first"; return 1; }
    if [[ -f "$snip" ]]; then
        cp -a "$snip" "$bak" || { warn "Could not back up $snip"; return 1; }
    fi
    _aop_write_mode "$want" || { rm -f "$bak"; return 1; }
    if _nginx_write_origin_pull_snippet && nginx -t >/dev/null 2>&1; then
        rm -f "$bak"
        systemctl reload nginx || { warn "nginx reload failed — run: systemctl status nginx"; return 1; }
        return 0
    fi
    warn "nginx -t failed with origin pulls '$want' — previous setting ('$old') restored:"
    nginx -t 2>&1 | tail -n 5
    if [[ -f "$bak" ]]; then mv -f "$bak" "$snip" || warn "Could not restore $snip"; fi
    _aop_write_mode "$old" || true
    return 1
}

# ─── Proof that Cloudflare presents the certificate ────────────────────────────
# A probe is a request from this server to https://<domain>/ through Cloudflare with a
# random marker in the User-Agent; the origin-pull log records the marker, whether the
# peer was a Cloudflare edge and the verification result.
_aop_probe() {
    local tok="$1"
    [[ -n "${DOMAIN:-}" ]] || { printf '000'; return 0; }
    curl -s -o /dev/null --max-time 15 -A "office-tools-origin-pull-probe/${tok}" \
        -w '%{http_code}' "https://${DOMAIN}/?origin-pull-probe=${tok}" 2>/dev/null || true
}

# Prints "<from_cf> <verify>" for each log line carrying the marker.
_aop_probe_lines() {
    [[ -f "$OT_AOP_LOG" ]] || return 0
    tail -n 5000 "$OT_AOP_LOG" | awk -v t="$1" '$3 == t { v = $4; gsub(/"/, "", v); print $2, v }'
}

# Prints "<cf_total> <cf_success> <direct_total>" for log lines newer than epoch $1.
_aop_log_counts() {
    if [[ ! -f "$OT_AOP_LOG" ]]; then printf '0 0 0'; return 0; fi
    tail -n 200000 "$OT_AOP_LOG" | awk -v s="$1" '
        $1 >= s { if ($2 == "1") { cf++; if ($4 == "\"SUCCESS\"") ok++ } else direct++ }
        END { printf "%d %d %d", cf, ok, direct }'
}

# 0 when enforcing is safe: a probe through Cloudflare verified (or, if a probe cannot be
# made, at least 20 Cloudflare requests verified in the last 15 min), and no Cloudflare
# request in the last 2 min came without a valid certificate. Sets _AOP_PROBE_OK.
_AOP_PROBE_OK=0
_aop_verify() {
    local now tok code lines c15 o15 d15 c2 o2 d2 ok=0
    _AOP_PROBE_OK=0
    if [[ "$(_aop_mode)" == "off" ]]; then
        warn "Origin pulls are off, so nothing is logged yet — start verification logging first."
        return 1
    fi
    tok=$(openssl rand -hex 8 2>/dev/null) || tok=""
    if [[ -n "$tok" && -n "${DOMAIN:-}" ]]; then
        info "Probing https://${DOMAIN}/ through Cloudflare…"
        code=$(_aop_probe "$tok"); sleep 1
        lines=$(_aop_probe_lines "$tok")
        if [[ -n "$lines" ]] && ! grep -qv '^1 SUCCESS$' <<< "$lines"; then
            success "Probe (HTTP ${code}): arrived from a Cloudflare edge with a valid client certificate."
            _AOP_PROBE_OK=1
        elif [[ -n "$lines" ]]; then
            warn "Probe (HTTP ${code}) reached the origin WITHOUT a valid certificate: $(tr '\n' ' ' <<< "$lines")"
            warn "Cloudflare is not presenting this server's certificate yet (upload + zone-level toggle)."
        else
            warn "Probe (HTTP ${code}) did not show up in $OT_AOP_LOG — falling back to recent traffic."
        fi
    else
        warn "No domain configured or no openssl — cannot probe; using recent traffic only."
    fi
    now=$(date +%s)
    read -r c15 o15 d15 <<< "$(_aop_log_counts $((now - 900)))"
    read -r c2 o2 d2 <<< "$(_aop_log_counts $((now - 120)))"
    echo -e "  Last 15 min: ${BOLD}${o15}/${c15}${RESET} Cloudflare requests verified · ${d15} came straight to this server"
    echo -e "  Last  2 min: ${BOLD}${o2}/${c2}${RESET} Cloudflare requests verified · ${d2} came straight to this server"
    if (( _AOP_PROBE_OK )) || (( o15 >= 20 && o15 == c15 )); then ok=1; fi
    if (( c2 > o2 )); then
        warn "$((c2 - o2)) Cloudflare request(s) in the last 2 min had no valid certificate — wait and verify again."
        ok=0
    fi
    if (( d15 > 0 )); then
        warn "Requests that bypass Cloudflare (monitors, scanners, a grey-cloud DNS record) are refused once enforced."
    fi
    (( ok )) || { warn "Not proven safe to enforce."; return 1; }
    success "Cloudflare presents this server's certificate: safe to enforce."
    return 0
}

# ─── Mode actions ──────────────────────────────────────────────────────────────
aop_start_logging() {
    aop_ensure_certs || return 1
    _aop_apply_mode log || return 1
    success "Origin pulls: log — the certificate is checked and logged to $OT_AOP_LOG, never required."
    return 0
}

aop_enforce() {
    local _a tok code lines
    load_conf
    [[ -f "$OT_AOP_DIR/ca.crt" ]] || { warn "No origin-pull certificate — generate and upload it first."; return 1; }
    _aop_verify || { warn "Enforcement NOT turned on."; return 1; }
    echo ""
    echo -e "  Enforcing closes every request that does not carry the certificate, on the whole site."
    echo -e "  Break-glass over SSH if anything goes wrong: ${BOLD}sudo bash deploy.sh --aop-off${RESET}"
    echo -ne "  Type ${BOLD}ENFORCE${RESET} to turn it on: "; read -r _a
    [[ "$_a" == "ENFORCE" ]] || { info "Not enforced."; return 0; }
    _aop_apply_mode enforce || return 1
    if (( _AOP_PROBE_OK )); then
        sleep 2
        tok=$(openssl rand -hex 8 2>/dev/null) || tok="recheck$RANDOM"
        code=$(_aop_probe "$tok"); sleep 1
        lines=$(_aop_probe_lines "$tok")
        if [[ "$code" =~ ^[234][0-9][0-9]$ && -n "$lines" ]] && ! grep -qv '^1 SUCCESS$' <<< "$lines"; then
            success "Enforced — a fresh probe through Cloudflare still gets HTTP ${code}."
            return 0
        fi
        warn "After enforcing, the probe got HTTP ${code} (${lines:-not logged}) — going back to log mode."
        _aop_apply_mode log || warn "Could not go back — run: sudo bash deploy.sh --aop-off"
        return 1
    fi
    warn "Enforced without a post-check (no probe possible). Open https://${DOMAIN:-<domain>}/ now;"
    warn "if it fails: sudo bash deploy.sh --aop-off"
    return 0
}

# Break-glass: stop refusing requests (log mode). If even that fails nginx -t, turn the
# client-certificate check off entirely. Safe to run non-interactively.
aop_break_glass() {
    if _aop_apply_mode log; then
        success "Origin pulls are no longer enforced (mode: log). Requests are served again."
        return 0
    fi
    if _aop_apply_mode off; then
        success "Origin pulls turned off. Requests are served again."
        return 0
    fi
    warn "Could not change the origin-pull snippet. By hand: put a single comment line in"
    warn "$(_aop_snippet), then: nginx -t && systemctl reload nginx"
    return 1
}

aop_turn_off() {
    _aop_apply_mode off || return 1
    success "Origin pulls: off — no client certificate is requested. The certificate files are kept."
    return 0
}

# ─── Status ────────────────────────────────────────────────────────────────────
aop_status() {
    local d="$OT_AOP_DIR" end days now c15 o15 d15
    echo -e "  Mode         : ${BOLD}$(_aop_mode)${RESET}   ${DIM}(off → log → enforce)${RESET}"
    if [[ -f "$d/client.crt" ]]; then
        end=$(openssl x509 -in "$d/client.crt" -noout -enddate 2>/dev/null | cut -d= -f2) || end=""
        days=""
        [[ -n "$end" ]] && days=$(( ($(date -d "$end" +%s 2>/dev/null || date +%s) - $(date +%s)) / 86400 ))
        echo -e "  Certificate  : $d/client.crt  ${DIM}(expires ${end:-?}, ${days:-?} days)${RESET}"
        echo -e "  SHA-256      : $(openssl x509 -in "$d/client.crt" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)"
        if [[ -n "$days" ]] && (( days < 90 )); then
            warn "The client certificate expires in ${days} days — an expired one fails every enforced request."
        fi
    else
        echo -e "  Certificate  : ${DIM}not created (Option 5 creates it, or 'Generate' here)${RESET}"
    fi
    now=$(date +%s)
    read -r c15 o15 d15 <<< "$(_aop_log_counts $((now - 900)))"
    echo -e "  Last 15 min  : ${o15}/${c15} Cloudflare requests verified · ${d15} direct  ${DIM}($OT_AOP_LOG)${RESET}"
    return 0
}

# ─── Cloudflare upload ─────────────────────────────────────────────────────────
_aop_dashboard_steps() {
    local d="$OT_AOP_DIR"
    section "Cloudflare dashboard steps (zone of ${DOMAIN:-your domain})"
    echo -e "  1. SSL/TLS → Overview: encryption mode ${BOLD}Full${RESET} or ${BOLD}Full (strict)${RESET} (AOP does nothing on Off/Flexible)."
    echo -e "  2. SSL/TLS → Origin Server → ${BOLD}Authenticated Origin Pulls${RESET} tab → Zone-level → ${BOLD}Upload certificate${RESET}."
    echo -e "     Certificate: the PEM printed below.  Private key: copy it yourself with"
    echo -e "     ${BOLD}sudo cat $d/client.key${RESET}  (this menu never prints it). Continue → Done."
    echo -e "  3. In the Zone-level section switch the toggle to ${BOLD}On${RESET}."
    echo -e "     ${DIM}Not the global toggle alone: Cloudflare's shared certificate is presented for every customer.${RESET}"
    echo -e "  4. Back here: Start verification logging → Verify → Enforce."
    echo ""
    cat "$d/client.crt"
}

_aop_json() {
    # Reads a Cloudflare API response. Never prints a private_key field.
    node -e '
const fs = require("fs");
const [mode, file, arg] = process.argv.slice(1);
let j;
try { j = JSON.parse(fs.readFileSync(file, "utf8")); } catch { console.log("error\tnot a JSON answer"); process.exit(1); }
if (j.success !== true) {
  const e = (j.errors || []).map(x => `${x.code}: ${x.message}`).join("; ");
  console.log(`error\t${e || "request refused"}`); process.exit(1);
}
const body = s => String(s || "").replace(/-----[^-]+-----|\s/g, "");
if (mode === "enabled") console.log(j.result && j.result.enabled === true ? "on" : "off");
else if (mode === "find") {
  const want = body(fs.readFileSync(arg, "utf8"));
  const hit = (Array.isArray(j.result) ? j.result : []).find(c => body(c.certificate) === want);
  console.log(hit ? [hit.id, hit.status || "?", hit.expires_on || "?"].join("\t") : "none");
} else if (mode === "created") console.log([j.result?.id || "?", j.result?.status || "?"].join("\t"));
' "$@"
}

# _aop_cf <work dir> <METHOD> <path under /zones/{id}> [body file] → response in <dir>/out
_aop_cf() {
    local w="$1" method="$2" p="$3" body="${4:-}" code
    local args=(-sS --max-time 30 -X "$method" -H "@$w/hdr" -o "$w/out" -w '%{http_code}')
    [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data-binary "@$body")
    code=$(curl "${args[@]}" "${OT_AOP_CF_API}/zones/${_AOP_ZONE}${p}" 2>/dev/null) || code="000"
    [[ "$code" == "000" ]] && { printf '{"success":false,"errors":[{"code":0,"message":"no answer from api.cloudflare.com"}]}' > "$w/out"; }
    return 0
}

_AOP_ZONE=""
_aop_cloudflare_in() {
    local w="$1" d="$OT_AOP_DIR" envf="$BACKEND_DIR/.env" tok zone r id status exp _a
    echo -e "  Needs a Cloudflare API token with ${BOLD}Zone → SSL and Certificates → Edit${RESET} for this zone."
    echo -e "  ${DIM}The cache-purge token (CF_API_TOKEN) usually lacks it; a token typed here is not stored.${RESET}"
    echo -ne "  Token (hidden; Enter = CF_API_TOKEN from the backend .env; d = dashboard steps): "
    read -rs tok; echo ""
    [[ "$tok" == "d" ]] && { _aop_dashboard_steps; return 0; }
    [[ -n "$tok" ]] || tok="$(_admin_env_value "$envf" CF_API_TOKEN)"
    [[ "$tok" =~ ^[A-Za-z0-9_-]{20,200}$ ]] || { warn "No usable token."; _aop_dashboard_steps; return 1; }
    zone="$(_admin_env_value "$envf" CF_ZONE_ID)"
    if [[ ! "$zone" =~ ^[0-9a-f]{32}$ ]]; then
        echo -ne "  Zone ID (Cloudflare dashboard → the domain → Overview → API): "; read -r zone
    fi
    [[ "$zone" =~ ^[0-9a-f]{32}$ ]] || { warn "Not a zone ID."; return 1; }
    _AOP_ZONE="$zone"
    # Header file, not argv: a command line is visible to every local user in ps.
    printf 'Authorization: Bearer %s\n' "$tok" > "$w/hdr" || { warn "Could not write $w/hdr"; return 1; }
    tok=""

    _aop_cf "$w" GET /origin_tls_client_auth
    r=$(_aop_json find "$w/out" "$d/client.crt") || {
        warn "Cloudflare refused: ${r#*$'\t'}"
        warn "The token needs Zone → SSL and Certificates → Edit (Read is enough to look, not to upload)."
        _aop_dashboard_steps; return 1; }
    if [[ "$r" == "none" ]]; then
        echo -e "  This server's client certificate is not on zone ${zone} yet."
        ask_proceed "Upload the client certificate and its private key to Cloudflare" || return 0
        # PEM is base64, dashes, spaces and newlines only, so turning newlines into \n is
        # all the JSON escaping it needs; anything else is refused rather than escaped.
        if grep -qv '^[A-Za-z0-9+/= -]*$' "$d/client.crt" "$d/client.key"; then
            warn "Unexpected characters in the PEM files — not uploaded."; return 1
        fi
        {
            printf '{"certificate":"'; awk '{ sub(/\r$/, ""); printf "%s\\n", $0 }' "$d/client.crt"
            printf '","private_key":"'; awk '{ sub(/\r$/, ""); printf "%s\\n", $0 }' "$d/client.key"
            printf '"}'
        } > "$w/body" || { warn "Could not write $w/body"; return 1; }
        _aop_cf "$w" POST /origin_tls_client_auth "$w/body"
        rm -f "$w/body"
        r=$(_aop_json created "$w/out") || { warn "Upload refused: ${r#*$'\t'}"; return 1; }
        IFS=$'\t' read -r id status <<< "$r"
        success "Uploaded: certificate id ${id}, status ${status}"
    else
        IFS=$'\t' read -r id status exp <<< "$r"
        success "Already on Cloudflare: certificate id ${id}, status ${status}, expires ${exp}"
    fi

    _aop_cf "$w" GET /origin_tls_client_auth/settings
    r=$(_aop_json enabled "$w/out") || { warn "Could not read the zone-level setting: ${r#*$'\t'}"; return 1; }
    if [[ "$r" == "on" ]]; then
        success "Zone-level Authenticated Origin Pulls is on."
    else
        if [[ "$(_aop_mode)" == "off" ]]; then
            echo -e "  Recommended first: start verification logging, so the result can be checked."
            echo -ne "  Start it now? [Y/n]: "; read -r _a
            [[ "${_a,,}" == "n" ]] || aop_start_logging || return 1
        fi
        ask_proceed "Turn on zone-level Authenticated Origin Pulls for zone ${zone}" || return 0
        printf '{"enabled":true}' > "$w/body" || { warn "Could not write $w/body"; return 1; }
        _aop_cf "$w" PUT /origin_tls_client_auth/settings "$w/body"
        r=$(_aop_json enabled "$w/out") || { warn "Cloudflare refused: ${r#*$'\t'}"; return 1; }
        if [[ "$r" != "on" ]]; then
            warn "Cloudflare answered but the setting reads '${r}'."
            return 1
        fi
        success "Zone-level Authenticated Origin Pulls turned on."
    fi
    echo -e "  Next: wait a minute, then Verify; Enforce once it passes."
    return 0
}

aop_cloudflare() {
    local w rc
    load_conf
    aop_ensure_certs || return 1
    command -v curl >/dev/null 2>&1 && command -v node >/dev/null 2>&1 \
        || { warn "curl or node missing — use the dashboard steps."; _aop_dashboard_steps; return 0; }
    # Inside the root-only certificate directory: the token and the upload body (which
    # carries the private key) are no more exposed there than the key itself, even if
    # this is interrupted before the cleanup below.
    w=$(mktemp -d "$OT_AOP_DIR/.cf.XXXXXX") || { warn "Could not create a work directory in $OT_AOP_DIR"; return 1; }
    _aop_cloudflare_in "$w"; rc=$?
    rm -rf "$w"
    return "$rc"
}

# ─── Option 6 → l ──────────────────────────────────────────────────────────────
origin_pull_menu() {
    local _sub
    while true; do
        section "Cloudflare origin lock — Authenticated Origin Pulls (own certificate)"
        load_conf
        aop_status
        echo ""
        echo -e "    ${BOLD}1)${RESET}  Cloudflare: upload + turn on  ${DIM}API with confirmation, or the dashboard steps${RESET}"
        echo -e "    ${BOLD}2)${RESET}  Start verification logging   ${DIM}request + check the certificate, never require it${RESET}"
        echo -e "    ${BOLD}3)${RESET}  Verify                       ${DIM}probe through Cloudflare + recent requests (changes nothing)${RESET}"
        echo -e "    ${BOLD}4)${RESET}  Enforce                      ${DIM}verify first; closes everything without the certificate${RESET}"
        echo -e "    ${BOLD}5)${RESET}  Stop enforcing (break-glass) ${DIM}back to log · same as: sudo bash deploy.sh --aop-off${RESET}"
        echo -e "    ${BOLD}6)${RESET}  Turn off                     ${DIM}no client certificate requested; files kept${RESET}"
        echo -e "    ${BOLD}7)${RESET}  Dashboard steps              ${DIM}what to click in Cloudflare, and the certificate PEM${RESET}"
        echo -e "    ${BOLD}0)${RESET}  Back"
        echo ""
        echo -ne "  Choose [0-7]: "; read -r _sub
        echo ""
        case "$_sub" in
            1) aop_cloudflare      || warn "Cloudflare step not completed." ;;
            2) aop_start_logging   || warn "Logging not started." ;;
            3) _aop_verify         || true ;;
            4) aop_enforce         || true ;;
            5) aop_break_glass     || true ;;
            6) aop_turn_off        || warn "Not changed." ;;
            7) if aop_ensure_certs; then _aop_dashboard_steps; fi ;;
            0) return 0 ;;
            *) warn "Invalid: $_sub"; continue ;;
        esac
        press_enter
    done
}
