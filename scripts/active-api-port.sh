#!/usr/bin/env bash
# Print the localhost port of the live Stayblz API.
set -euo pipefail
name=$(bash "$(dirname "$0")/active-api-name.sh")
case "$name" in
  stayblz-api-green) printf '%s\n' 4001 ;;
  *) printf '%s\n' 4000 ;;
esac
