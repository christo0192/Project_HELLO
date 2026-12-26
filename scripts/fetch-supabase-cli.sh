#!/usr/bin/env bash
# Download one fixed release of the Supabase command line for Linux and check it before anything runs it.
#
# The production jobs of deploy-fly.yml call this in a step that holds no credential; the steps that hold the
# database password then run the checked file. A registry or a release that serves something else stops the job
# here. A new version needs its checksum in the table below (the release page lists it next to the file).
#
# Usage: fetch-supabase-cli.sh <version> <empty or new directory>    -> <directory>/supabase
set -euo pipefail

version="${1:-}"
target="${2:-}"
[ -n "$version" ] && [ -n "$target" ] || { echo "usage: $0 <version> <directory>" >&2; exit 2; }

case "$version" in
  2.110.0) sha256=876f439e85d296bf095d906ca91cadeb5509d753b4d98ee823e5752d578ff92b ;;
  2.118.0) sha256=f6089a86fb9d9221c958193a277338daddd6822f706929943812fa32e106c86d ;;
  *) echo "::error::no checksum is recorded for Supabase CLI ${version}; add it to $0" >&2; exit 1 ;;
esac

mkdir -p "$target"
archive="$target/supabase.tar.gz"
trap 'rm -f "$archive"' EXIT
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
  --retry 3 --retry-delay 2 --retry-all-errors --max-time 60 --output "$archive" \
  "https://github.com/supabase/cli/releases/download/v${version}/supabase_${version}_linux_amd64.tar.gz"

if ! echo "${sha256}  ${archive}" | sha256sum --check --status; then
  echo "::error::Supabase CLI ${version} does not match its recorded checksum; it was not unpacked" >&2
  exit 1
fi
tar -xzf "$archive" -C "$target"
[ -f "$target/supabase" ] || { echo "::error::the release holds no file named supabase" >&2; exit 1; }
chmod 755 "$target/supabase"
echo "Supabase CLI ${version}: checksum ok"
