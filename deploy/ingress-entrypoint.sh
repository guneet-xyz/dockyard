#!/bin/sh
set -eu

mode="${1:-run}"
case "$mode" in
  run|validate|--print-config) ;;
  *) exec caddy "$@" ;;
esac
if [ "$#" -gt 0 ]; then
  shift
fi

invalid_url() {
  printf '%s must be a root http:// or https:// URL with a hostname and optional port (1-65535); credentials, paths, queries, and fragments are not supported.\n' "$1" >&2
  exit 1
}

root_url() {
  name="$1"
  value="$2"
  # Reject newlines before matching: grep alone could accept just one valid line.
  if [ "$(printf '%s\n' "$value" | wc -l)" -ne 1 ]; then
    invalid_url "$name"
  fi
  if ! printf '%s\n' "$value" | LC_ALL=C grep -Eq '^https?://([A-Za-z0-9_]([A-Za-z0-9_.-]*[A-Za-z0-9_])?|\[[0-9A-Fa-f:.]+\])(:[0-9]{1,5})?/?$'; then
    invalid_url "$name"
  fi
  value="${value%/}"
  authority="${value#*://}"
  port=""
  case "$authority" in
    \[*\]) ;;
    *:*) port="${authority##*:}" ;;
  esac
  if [ -n "$port" ] && { [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; }; then
    invalid_url "$name"
  fi
  printf '%s\n' "$value"
}

invalid_trusted_proxies() {
  printf 'TRUSTED_PROXIES must be a comma- or whitespace-separated list of IPv4/IPv6 addresses or CIDRs.\n' >&2
  exit 1
}

is_valid_ipv4() {
  v4_addr="$1"
  if ! printf '%s\n' "$v4_addr" | LC_ALL=C grep -Eq '^(0|[1-9][0-9]{0,2})(\.(0|[1-9][0-9]{0,2})){3}$'; then
    return 1
  fi
  v4_old_ifs="$IFS"
  IFS=.
  # shellcheck disable=SC2086
  set -- $v4_addr
  IFS="$v4_old_ifs"
  for v4_octet in "$@"; do
    if [ "$v4_octet" -gt 255 ]; then
      return 1
    fi
  done
  return 0
}

is_valid_ipv6() {
  v6_addr="$1"
  if ! printf '%s\n' "$v6_addr" | LC_ALL=C grep -Eq '^[0-9A-Fa-f:.]+$'; then
    return 1
  fi
  case "$v6_addr" in
    *:*:*) ;;
    *:*)
      [ "$v6_addr" = "::" ] || return 1
      ;;
    *) return 1 ;;
  esac
  case "$v6_addr" in
    *:::*) return 1 ;;
    *::*::*) return 1 ;;
    :[!:]*) return 1 ;;
    *[!:]":") return 1 ;;
  esac
  case "$v6_addr" in
    *.*)
      v6_tail="${v6_addr##*:}"
      if ! is_valid_ipv4 "$v6_tail"; then
        return 1
      fi
      v6_addr="${v6_addr%:"$v6_tail"}:0:0"
      case "$v6_addr" in
        *.*) return 1 ;;
      esac
      ;;
  esac
  v6_has_compress=0
  case "$v6_addr" in
    *::*) v6_has_compress=1 ;;
  esac
  v6_group_count=0
  v6_remaining="$v6_addr"
  while [ -n "$v6_remaining" ]; do
    case "$v6_remaining" in
      *:*)
        v6_part="${v6_remaining%%:*}"
        v6_remaining="${v6_remaining#*:}"
        ;;
      *)
        v6_part="$v6_remaining"
        v6_remaining=""
        ;;
    esac
    if [ -z "$v6_part" ]; then
      continue
    fi
    if ! printf '%s\n' "$v6_part" | LC_ALL=C grep -Eq '^[0-9A-Fa-f]{1,4}$'; then
      return 1
    fi
    v6_group_count=$((v6_group_count + 1))
  done
  if [ "$v6_has_compress" -eq 1 ]; then
    [ "$v6_group_count" -le 7 ] || return 1
  else
    [ "$v6_group_count" -eq 8 ] || return 1
  fi
  return 0
}

parse_trusted_proxies() {
  proxies_raw="$1"
  if [ -z "$proxies_raw" ]; then
    printf '\n'
    return 0
  fi
  if [ "$(printf '%s\n' "$proxies_raw" | wc -l)" -ne 1 ]; then
    invalid_trusted_proxies
  fi
  case "$proxies_raw" in
    *"$(printf '\r')"*) invalid_trusted_proxies ;;
  esac
  proxies_normalized=$(printf '%s' "$proxies_raw" | tr ',' ' ')
  proxies_result=""
  set -f
  for proxy_token in $proxies_normalized; do
    case "$proxy_token" in
      */*/*) invalid_trusted_proxies ;;
      */*)
        proxy_addr="${proxy_token%/*}"
        proxy_prefix="${proxy_token#*/}"
        if [ -z "$proxy_addr" ] || [ -z "$proxy_prefix" ]; then
          invalid_trusted_proxies
        fi
        ;;
      *)
        proxy_addr="$proxy_token"
        proxy_prefix=""
        ;;
    esac
    if is_valid_ipv4 "$proxy_addr"; then
      if [ -n "$proxy_prefix" ]; then
        if ! printf '%s\n' "$proxy_prefix" | LC_ALL=C grep -Eq '^(0|[1-9][0-9]?)$' || [ "$proxy_prefix" -gt 32 ]; then
          invalid_trusted_proxies
        fi
      fi
    elif is_valid_ipv6 "$proxy_addr"; then
      if [ -n "$proxy_prefix" ]; then
        if ! printf '%s\n' "$proxy_prefix" | LC_ALL=C grep -Eq '^(0|[1-9][0-9]{0,2})$' || [ "$proxy_prefix" -gt 128 ]; then
          invalid_trusted_proxies
        fi
      fi
    else
      invalid_trusted_proxies
    fi
    if [ -z "$proxies_result" ]; then
      proxies_result="$proxy_token"
    else
      proxies_result="$proxies_result $proxy_token"
    fi
  done
  set +f
  printf '%s\n' "$proxies_result"
}

public_url=$(root_url INGRESS_PUBLIC_URL "${INGRESS_PUBLIC_URL-http://localhost:3000}")
web_url=$(root_url WEB_UPSTREAM_URL "${WEB_UPSTREAM_URL-http://web:3000}")
registry_url=$(root_url REGISTRY_UPSTREAM_URL "${REGISTRY_UPSTREAM_URL-http://registry:5000}")
trusted_proxies=$(parse_trusted_proxies "${TRUSTED_PROXIES-}")
authority="${public_url#*://}"
case "$authority" in
  \[*) public_host="${authority%%]*}]" ;;
  *) public_host="${authority%%:*}" ;;
esac

render_config() {
  case "$public_url" in
    https://*) auto_https_option="auto_https disable_redirects" ;;
    http://*) auto_https_option="auto_https off" ;;
  esac

  printf '{\n'
  printf '  %s\n' "$auto_https_option"
  if [ -n "$trusted_proxies" ]; then
    printf '  servers {\n'
    printf '    trusted_proxies static %s\n' "$trusted_proxies"
    printf '  }\n'
  fi
  printf '}\n'

  cat <<EOF

(dockyard_routes) {
  @registry path /v2 /v2/*
  handle @registry {
    # Preserve the path, client authorization, and registry response headers.
    # Never insert the web app's privileged service token.
    reverse_proxy $registry_url {
      flush_interval -1
      transport http {
        compression off
      }
    }
  }
  handle {
    request_body {
      max_size 8MB
    }
    encode zstd gzip
    reverse_proxy $web_url
  }
}
EOF

  case "$public_url" in
    https://*)
      cat <<EOF

:80 {
  redir $public_url{uri} 308
}

https://$public_host {
  import dockyard_routes
}
EOF
      ;;
    http://*)
      cat <<'EOF'

:80 {
  import dockyard_routes
}
EOF
      ;;
  esac

  cat <<EOF

http://:8081 {
  bind 127.0.0.1
  handle /healthz {
    rewrite * /api/health
    reverse_proxy $web_url
  }
  handle {
    respond "Not found" 404
  }
}
EOF
}

if [ "$mode" = --print-config ]; then
  render_config
  exit 0
fi

umask 077
config=/tmp/dockyard-Caddyfile
render_config > "$config"
caddy fmt --overwrite "$config"
if [ "$mode" = validate ]; then
  exec caddy validate --config "$config" --adapter caddyfile "$@"
fi
caddy validate --config "$config" --adapter caddyfile
exec caddy run --config "$config" --adapter caddyfile "$@"
