#!/usr/bin/env bash
# Encrypt one env JSON object for deploy/env-requests/*.enc.json.
# Usage: scripts/env-request-encrypt.sh <pubkey.pem> <input.json> > out.enc.json
set -eu
if [ "$#" -ne 2 ]; then
  echo "Usage: scripts/env-request-encrypt.sh <pubkey.pem> <input.json>" >&2
  exit 1
fi
pubkey=$1
input=$2
if [ ! -f "$pubkey" ] || [ ! -f "$input" ]; then
  echo "The public key and input JSON must both exist." >&2
  exit 1
fi
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
openssl rand 32 > "$work/aes.key"
openssl rand 16 > "$work/aes.iv"
keyhex=$(od -An -tx1 -N 32 "$work/aes.key" | tr -d ' \n')
ivhex=$(od -An -tx1 -N 16 "$work/aes.iv" | tr -d ' \n')
openssl enc -aes-256-cbc -K "$keyhex" -iv "$ivhex" -in "$input" -out "$work/data.bin"
openssl pkeyutl -encrypt -pubin -inkey "$pubkey" \
  -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 \
  -in "$work/aes.key" -out "$work/wrapped.bin"
KEY_B64=$(base64 -w0 "$work/wrapped.bin" 2>/dev/null || base64 "$work/wrapped.bin" | tr -d '\n')
DATA_B64=$(base64 -w0 "$work/data.bin" 2>/dev/null || base64 "$work/data.bin" | tr -d '\n')
printf '{"key":"%s","iv":"%s","data":"%s"}\n' "$KEY_B64" "$ivhex" "$DATA_B64"
