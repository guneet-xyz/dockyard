#!/bin/sh
set -eu
umask 077

CERTS_DIR=${DOCKYARD_CERTS_DIR:-/certs}
PUBLIC_CERTS_DIR=${DOCKYARD_PUBLIC_CERTS_DIR:-/public-certs}
REGISTRY_DATA_DIR=${DOCKYARD_REGISTRY_DATA_DIR:-/var/lib/registry}
OWNER="1001:1001"

tmp_public_crt=""
cleanup() {
  if [ -n "$tmp_public_crt" ]; then
    rm -f "$tmp_public_crt"
  fi
}
trap cleanup EXIT

mkdir -p "$CERTS_DIR" "$PUBLIC_CERTS_DIR"
if [ "$CERTS_DIR" = "$PUBLIC_CERTS_DIR" ] || [ "$(stat -c '%d:%i' "$CERTS_DIR")" = "$(stat -c '%d:%i' "$PUBLIC_CERTS_DIR")" ]; then
  echo "Private and public certificate directories must be distinct." >&2
  exit 1
fi

if [ ! -s "$CERTS_DIR/token.key" ] || [ ! -s "$CERTS_DIR/token.crt" ]; then
  openssl req -newkey rsa:4096 -nodes -keyout "$CERTS_DIR/token.key" \
    -x509 -sha256 -days 3650 -out "$CERTS_DIR/token.crt" \
    -subj "/CN=Dockyard registry token signing" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,digitalSignature,keyCertSign"
fi
chown -R "$OWNER" "$CERTS_DIR"
chmod 750 "$CERTS_DIR"
chmod 600 "$CERTS_DIR/token.key"
chmod 644 "$CERTS_DIR/token.crt"

# Expose only the public verifier certificate to the registry container.
rm -rf "$PUBLIC_CERTS_DIR/token.key"
tmp_public_crt=$(mktemp "$PUBLIC_CERTS_DIR/.token.crt.XXXXXX")
cp "$CERTS_DIR/token.crt" "$tmp_public_crt"
chmod 644 "$tmp_public_crt"
chown "$OWNER" "$tmp_public_crt"
mv -f "$tmp_public_crt" "$PUBLIC_CERTS_DIR/token.crt"
tmp_public_crt=""
chown "$OWNER" "$PUBLIC_CERTS_DIR"
chmod 755 "$PUBLIC_CERTS_DIR"

# Prepare registry storage ownership for the non-root registry container without
# recursively traversing already-migrated data on repeated restarts.
if [ -d "$REGISTRY_DATA_DIR" ]; then
  needs_registry_chown=0
  for path in \
    "$REGISTRY_DATA_DIR" \
    "$REGISTRY_DATA_DIR/docker" \
    "$REGISTRY_DATA_DIR/docker/registry" \
    "$REGISTRY_DATA_DIR/docker/registry/v2" \
    "$REGISTRY_DATA_DIR/docker/registry/v2/blobs" \
    "$REGISTRY_DATA_DIR/docker/registry/v2/repositories"; do
    if [ -e "$path" ] && [ "$(stat -c '%u:%g' "$path")" != "$OWNER" ]; then
      needs_registry_chown=1
      break
    fi
  done
  if [ "$needs_registry_chown" -eq 1 ]; then
    chown -R "$OWNER" "$REGISTRY_DATA_DIR"
    chmod u+rwx "$REGISTRY_DATA_DIR"
  fi
fi

echo "Registry signing certificate ready."
