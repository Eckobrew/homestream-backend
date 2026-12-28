#!/bin/sh
# Test the same patched dependency used by the container, without modifying the module cache.
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d "${TMPDIR:-/tmp}/homestream-smb-test.XXXXXX")
trap 'rm -rf "$work"' EXIT HUP INT TERM
cp ./*.go go.mod go.sum "$work/"
dependency=$(go list -m -f '{{.Dir}}' github.com/sonroyaalmerol/go-smb-server)
cp -R "$dependency" "$work/smb-server"
chmod -R u+w "$work/smb-server"
patch -s -d "$work/smb-server" -p1 < macos-negotiate.patch
patch -s -d "$work/smb-server" -p1 < profile-identity.patch
cd "$work"
go mod edit -replace "github.com/sonroyaalmerol/go-smb-server=$work/smb-server"
go test ./...
go test github.com/sonroyaalmerol/go-smb-server/smb/server
go build -o "$work/music-smb" .
