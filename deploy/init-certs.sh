#!/bin/sh
set -eu
umask 077

CERTS_DIR=${DOCKYARD_CERTS_DIR:-/certs}
PUBLIC_CERTS_DIR=${DOCKYARD_PUBLIC_CERTS_DIR:-/public-certs}
REGISTRY_DATA_DIR=${DOCKYARD_REGISTRY_DATA_DIR:-/var/lib/registry}
OWNER="1001:1001"

tmp_key=""
tmp_crt=""
tmp_public_crt=""
cleanup() {
  for file in "$tmp_key" "$tmp_crt" "$tmp_public_crt"; do
    if [ -n "$file" ]; then
      rm -f "$file"
    fi
  done
}
trap cleanup EXIT

mkdir -p "$CERTS_DIR" "$PUBLIC_CERTS_DIR"
if [ "$CERTS_DIR" = "$PUBLIC_CERTS_DIR" ] || [ "$(stat -L -c '%d:%i' "$CERTS_DIR")" = "$(stat -L -c '%d:%i' "$PUBLIC_CERTS_DIR")" ]; then
  echo "Private and public certificate directories must be distinct." >&2
  exit 1
fi

key_path="$CERTS_DIR/token.key"
crt_path="$CERTS_DIR/token.crt"
key_present=0
crt_present=0
if [ -e "$key_path" ] || [ -L "$key_path" ]; then
  key_present=1
fi
if [ -e "$crt_path" ] || [ -L "$crt_path" ]; then
  crt_present=1
fi

if [ "$key_present" -eq 0 ] && [ "$crt_present" -eq 0 ]; then
  tmp_key=$(mktemp "$CERTS_DIR/.token.key.XXXXXX")
  tmp_crt=$(mktemp "$CERTS_DIR/.token.crt.XXXXXX")
  openssl req -newkey rsa:4096 -nodes -keyout "$tmp_key" \
    -x509 -sha256 -days 3650 -out "$tmp_crt" \
    -subj "/CN=Dockyard registry token signing" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,digitalSignature,keyCertSign"
  chmod 600 "$tmp_key"
  chmod 644 "$tmp_crt"
  chown "$OWNER" "$tmp_key" "$tmp_crt"
  mv -f "$tmp_key" "$key_path"
  tmp_key=""
  mv -f "$tmp_crt" "$crt_path"
  tmp_crt=""
elif [ "$key_present" -ne "$crt_present" ]; then
  echo "Partial signing keypair in $CERTS_DIR: both token.key and token.crt must exist together; refusing to overwrite." >&2
  exit 1
elif [ ! -f "$key_path" ] || [ ! -s "$key_path" ] || [ ! -f "$crt_path" ] || [ ! -s "$crt_path" ]; then
  echo "Invalid or empty signing keypair in $CERTS_DIR: both token.key and token.crt must be non-empty regular files; refusing to overwrite." >&2
  exit 1
fi

chown -R "$OWNER" "$CERTS_DIR"
chmod 750 "$CERTS_DIR"
chmod 600 "$key_path"
chmod 644 "$crt_path"

# Expose only the public verifier certificate to the registry container.
rm -rf "$PUBLIC_CERTS_DIR/token.key"
tmp_public_crt=$(mktemp "$PUBLIC_CERTS_DIR/.token.crt.XXXXXX")
cp "$crt_path" "$tmp_public_crt"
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
