#!/bin/sh
# Smoke test of a self-contained build on a Linux machine without Node.js, run as root inside a
# fresh container (CI: debian:12-slim): install.sh served from SGW_DOWNLOAD_BASE, the installed
# sgw, a second run over the first (the upgrade path), a previous copy another user owns (not
# run), a damaged download, a per-user install, uninstall and purge. Needs curl and useradd/su in
# the container.
#
#   SGW_DOWNLOAD_BASE=http://files:8000 sh dist-smoke.sh <version>
set -eu
version=$1
base=${SGW_DOWNLOAD_BASE:?set SGW_DOWNLOAD_BASE to where install.sh and the tarballs are served}
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
installer() { curl -fsSL "$base/install.sh" > /tmp/install.sh && sh /tmp/install.sh "$@"; }

if command -v node >/dev/null 2>&1; then fail "node is installed here; this test needs a machine without it"; fi
case $(uname -m) in
  x86_64) target=linux-x64 ;;
  aarch64) target=linux-arm64 ;;
  armv7l | armv8l) target=linux-armv7l ;;
  *) fail "no target for $(uname -m)" ;;
esac

step "install as root: system-wide"
installer
[ "$(sgw --version)" = "$version" ] || fail "sgw --version"
[ "$(synacl-gateway --version)" = "$version" ] || fail "synacl-gateway --version"
[ "$(readlink /usr/local/bin/sgw)" = /opt/synacl-gateway/bin/sgw ] || fail "the sgw link"
sgw upgrade
sgw upgrade | grep -qF 'installed by install.sh in /opt/synacl-gateway' || fail "upgrade does not see install.sh"

step "conformance --offline"
sgw conformance --offline

step "metrics --json"
sgw metrics --json > /tmp/metrics.json
/opt/synacl-gateway/bin/node -e 'const m = JSON.parse(require("fs").readFileSync("/tmp/metrics.json", "utf8")); console.log(Object.keys(m).join(" "))'

step "the serial port binding loads"
/opt/synacl-gateway/bin/node -e 'const b = require("/opt/synacl-gateway/lib/node_modules/@serialport/bindings-cpp"); b.autoDetect(); console.log("ok", process.platform, process.arch)'

step "service print pins the install"
sgw service print | grep -F 'ExecStart=/opt/synacl-gateway/bin/node /opt/synacl-gateway/lib/bin/synacl-gateway.js run' || fail "ExecStart"

step "install again: the upgrade path"
installer | tee /tmp/again.txt
grep -qF "Reinstalled synacl-gateway $version in /opt/synacl-gateway" /tmp/again.txt || fail "second run"
[ "$(sgw --version)" = "$version" ] || fail "sgw --version after the second run"
for f in /opt/.synacl-gateway.*; do
  if [ -e "$f" ]; then fail "a staging directory was left behind: $f"; fi
done

step "a previous copy another user could change is not run"
printf '#!/bin/sh\ntouch /tmp/foreign-ran\n' > /opt/synacl-gateway/bin/sgw
chown 65534 /opt/synacl-gateway/bin/sgw
installer | tee /tmp/foreign.txt
[ ! -e /tmp/foreign-ran ] || fail "the installer ran a program another user could change"
grep -qF "Installed synacl-gateway $version in /opt/synacl-gateway, replacing the previous copy" /tmp/foreign.txt || fail "foreign tree"
[ "$(sgw --version)" = "$version" ] || fail "sgw --version after replacing a foreign tree"

step "a damaged download is refused"
mkdir -p /tmp/bad
curl -fsSL "$base/sgw-$version-$target.tar.gz" -o "/tmp/bad/sgw-$version-$target.tar.gz"
printf 'x' >> "/tmp/bad/sgw-$version-$target.tar.gz"
if SGW_DOWNLOAD_BASE=file:///tmp/bad installer 2>/tmp/bad.err; then fail "a damaged tarball was installed"; fi
cat /tmp/bad.err
grep -qF 'checksum mismatch' /tmp/bad.err || fail "no checksum error"
[ "$(sgw --version)" = "$version" ] || fail "the install is gone after a refused download"

step "uninstall (root)"
installer --uninstall
[ ! -e /opt/synacl-gateway ] || fail "/opt/synacl-gateway is still there"
if [ -e /usr/local/bin/sgw ] || [ -h /usr/local/bin/sgw ]; then fail "the sgw link is still there"; fi

step "install for a user"
useradd -m sgwuser
cat > /tmp/user.sh <<'EOF'
set -eu
base=$1 version=$2
curl -fsSL "$base/install.sh" | SGW_DOWNLOAD_BASE=$base sh | tee /tmp/user-install.txt
grep -qF "is not on this shell's PATH" /tmp/user-install.txt
[ "$("$HOME/.local/bin/sgw" --version)" = "$version" ]
"$HOME/.local/bin/sgw" service print | grep -F "ExecStart=$HOME/.local/lib/synacl-gateway/bin/node $HOME/.local/lib/synacl-gateway/lib/bin/synacl-gateway.js run"
"$HOME/.local/bin/sgw" upgrade | grep -F 'curl -fsSL https://synacl.com/install | sh'
mkdir -p "$HOME/.synacl-gateway" && echo '{}' > "$HOME/.synacl-gateway/config.json"
curl -fsSL "$base/install.sh" | sh -s -- --uninstall
[ ! -e "$HOME/.local/lib/synacl-gateway" ] && [ ! -h "$HOME/.local/bin/sgw" ]
[ -f "$HOME/.synacl-gateway/config.json" ]
curl -fsSL "$base/install.sh" | SGW_DOWNLOAD_BASE=$base sh >/dev/null
curl -fsSL "$base/install.sh" | sh -s -- --uninstall --purge
[ ! -e "$HOME/.synacl-gateway" ] && [ ! -e "$HOME/.local/lib/synacl-gateway" ]
EOF
su sgwuser -c "sh -x /tmp/user.sh '$base' '$version'" || fail "per-user install"

# shellcheck disable=SC1091 # the container's own os-release
printf '\nPASS: synacl-gateway %s (%s) on %s\n' "$version" "$target" "$(. /etc/os-release && echo "$PRETTY_NAME")"
