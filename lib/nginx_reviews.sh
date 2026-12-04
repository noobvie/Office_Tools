# =============================================================================
# Office Tools — nginx side of the public reviews (ratings, comments, reports)
# Sourced by deploy.sh — not executable on its own.
# shellcheck shell=bash
# =============================================================================

# POST /tools-api/api/reviews/ (a review, or a report of one) gets its own, tighter limit
# per visitor on top of the general /tools-api/ zone: a post costs the backend a bot-check
# and a database transaction. Reading reviews (GET) is not counted here: the zone key
# $office_tools_reviews_key is empty for every method but POST, and nginx does not account
# an empty key (zone and map: the http-level conf in lib/nginx.sh).
#
# The zone key is the /64 for IPv6 (lib/nginx.sh), so an interface id is not a fresh bucket.
# Writing a review or a report is NOT access-logged: a log line (address, time, path) joined
# with the review's creation time would map every author and reporter to an address, which
# the keyed hashes in the database exist to prevent. A rejected request still appears in the
# error log (limit_req names the client), but an accepted one leaves no trace of its address.
#
# The backend limits much harder per visitor (3 reviews an hour, 10 a day, a per-address
# window); this zone only keeps a flood from reaching it. The body limit is far above the
# largest legitimate post (500 characters of comment plus the bot-check fields).
#
# Written to reviews.conf and included in each Office Tools server block. The longer
# prefix wins over `location ^~ /tools-api/`, so the location repeats that block's proxy
# headers.

_nginx_write_reviews_snippet() {
    local d="$OT_NGINX_SNIPPET_DIR"
    cat > "$d/reviews.conf" << REVIEWSEOF \
        || { warn "Could not write $d/reviews.conf"; return 1; }
# Office Tools — public reviews (managed by deploy.sh; lib/nginx_reviews.sh explains them)
# Zone: office_tools_reviews (defined in conf.d/00-office-tools-http.conf).
location ^~ /tools-api/api/reviews/ {
    proxy_pass            http://127.0.0.1:3001/api/reviews/;
    include               ${d}/limits-tools-api.conf;
    limit_req             zone=office_tools_reviews burst=6 nodelay;
    access_log            ${OT_NGINX_ACCESS_LOG} office_tools_noquery if=\$office_tools_reviews_logged;
    client_max_body_size  16k;
    proxy_http_version    1.1;
    proxy_set_header      Host              \$host;
    proxy_set_header      X-Real-IP         \$remote_addr;
    proxy_set_header      X-Forwarded-For   \$remote_addr;
    proxy_set_header      CF-Connecting-IP  "";
    proxy_set_header      X-Forwarded-Proto \$scheme;
    proxy_read_timeout    30s;
    proxy_send_timeout    30s;
}
REVIEWSEOF
    return 0
}
