#!/bin/sh
# Installs synacl-gateway, the reference gateway for the Synacl IoT platform, on a machine
# without Node.js: a self-contained build that carries its own Node.js runtime, checked
# against the sha256 written into this script when the release was built.
#
#   curl -fsSL https://synacl.com/install | sh
#   curl -fsSL https://synacl.com/install | sh -s -- [--system] [--version <v>] [--uninstall [--purge]]
#
# As a normal user: ~/.local/lib/synacl-gateway, with sgw and synacl-gateway linked in
# ~/.local/bin. As root, or with --system: /opt/synacl-gateway and /usr/local/bin.
# Running it again upgrades in place. It never asks a question and never runs sudo.
#
# Docs: https://github.com/synacl-iot/synacl-gateway/blob/main/docs/install.md
#
# Everything runs from main(), called on the last line inside { }: a download cut short
# anywhere before the end only defines functions, or is a syntax error, and does nothing.

REPO_URL=https://github.com/synacl-iot/synacl-gateway
INSTALL_URL=https://synacl.com/install
DOCKER_IMAGE=ghcr.io/synacl-iot/synacl-gateway
UNIT=synacl-gateway

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }

usage() {
  say "Usage: curl -fsSL $INSTALL_URL | sh -s -- [options]

  (no option)      install or upgrade synacl-gateway $version for this user (as root: system-wide)
  --system         install system-wide: /opt/synacl-gateway, links in /usr/local/bin
  --version <v>    the version to install (this script carries $version only)
  --uninstall      remove the program and its links; ~/.synacl-gateway is kept
  --purge          with --uninstall: also remove ~/.synacl-gateway (settings, state, buffer)
  -h, --help       show this help"
}

usage_error() {
  printf 'error: %s (see --help)\n' "$1" >&2
  exit 2
}

# asset <target>: this release's sha256 for <target>, and the oldest glibc (Linux) or
# macOS version its Node.js runs on. Filled in by scripts/build-dist.js.
asset() {
  case $1 in
    # @SGW_ASSETS@
    *) return 1 ;;
  esac
}

# version_lt A B: true when dotted version A is older than B (major.minor compared).
version_lt() {
  set -- "$1." "$2."
  vl_a1=${1%%.*}; vl_r=${1#*.}; vl_a2=${vl_r%%.*}
  vl_b1=${2%%.*}; vl_r=${2#*.}; vl_b2=${vl_r%%.*}
  : "${vl_a2:=0}" "${vl_b2:=0}"
  case $vl_a1$vl_a2$vl_b1$vl_b2 in *[!0-9]*) return 1 ;; esac
  [ "$vl_a1" -lt "$vl_b1" ] || { [ "$vl_a1" -eq "$vl_b1" ] && [ "$vl_a2" -lt "$vl_b2" ]; }
}

detect_target() {
  os=$(uname -s)
  arch=$(uname -m)
  case $os in
    Linux) os=linux ;;
    Darwin) os=darwin ;;
    MINGW* | MSYS* | CYGWIN* | Windows_NT)
      die "this installer is for Linux and macOS; on Windows (x64) run this in PowerShell: irm https://synacl.com/install.ps1 | iex (or install Node.js 20.11 or newer, then: npm i -g synacl-gateway)" ;;
    *) die "$os is not supported by this installer; use Docker ($DOCKER_IMAGE) or npm (npm i -g synacl-gateway)" ;;
  esac
  case $arch in
    x86_64 | amd64) arch=x64 ;;
    aarch64 | arm64) arch=arm64 ;;
    armv7* | armv8l) arch=armv7l ;;
    armv6*) die "32-bit ARMv6 (Raspberry Pi 1, Zero, Zero W) is not supported: Node.js publishes no build for it" ;;
    *) die "this processor ($arch) is not supported by this installer; use Docker ($DOCKER_IMAGE) or npm (npm i -g synacl-gateway)" ;;
  esac
  if [ "$os" = linux ] && [ "$(getconf LONG_BIT 2>/dev/null || echo 64)" = 32 ]; then
    # A 64-bit kernel can run a 32-bit system, e.g. 32-bit Raspberry Pi OS on a Pi 4 or 5.
    case $arch in
      arm64) arch=armv7l ;;
      x64) die "32-bit x86 systems are not supported; use npm (npm i -g synacl-gateway) with a Node.js built for them" ;;
    esac
  fi
  # An x86_64 shell under Rosetta on Apple silicon: the native build is the better fit.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
  target=$os-$arch
}

refuse_musl() {
  die "this system uses musl libc (Alpine or similar), and these builds need glibc; use the Docker image $DOCKER_IMAGE, or Node.js from your package manager and npm i -g synacl-gateway"
}

check_system() {
  if [ "$os" = darwin ]; then
    cs_mac=$(sw_vers -productVersion 2>/dev/null || true)
    if [ -n "$asset_macos" ] && [ -n "$cs_mac" ] && version_lt "$cs_mac" "$asset_macos"; then
      die "macOS $cs_mac is too old for this build (it needs $asset_macos or newer); use npm with a Node.js that supports your macOS"
    fi
    return 0
  fi
  cs_glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
  cs_glibc=${cs_glibc#glibc }
  if [ -z "$cs_glibc" ]; then
    case $(ldd --version 2>&1 || true) in *musl*) refuse_musl ;; esac
    for cs_f in /lib/ld-musl-*; do
      if [ -e "$cs_f" ]; then refuse_musl; fi
    done
    cs_line=$(ldd --version 2>/dev/null | sed -n 1p || true)
    cs_glibc=${cs_line##* }
  fi
  case $cs_glibc in
    [0-9]*.[0-9]*) ;;
    *) warn "could not tell which C library this system has; trying anyway"; return 0 ;;
  esac
  if [ -n "$asset_glibc" ] && version_lt "$cs_glibc" "$asset_glibc"; then
    die "glibc $cs_glibc is too old for this build (it needs $asset_glibc or newer, e.g. Debian 10, Ubuntu 20.04, RHEL 8); use the Docker image $DOCKER_IMAGE"
  fi
}

download() {
  if [ -t 2 ]; then dl_progress=--progress-bar; else dl_progress=--silent; fi
  if has curl; then
    case $1 in
      https://*) curl -fSL "$dl_progress" --retry 3 --proto '=https' --tlsv1.2 -o "$2" "$1" ;;
      *) curl -fSL "$dl_progress" --retry 3 -o "$2" "$1" ;;
    esac
  elif has wget; then
    wget -q -O "$2" "$1"
  else
    die "need curl or wget to download $1"
  fi
}

sha256_of() {
  if has sha256sum; then so_out=$(sha256sum "$1"); else so_out=$(shasum -a 256 "$1"); fi
  printf '%s\n' "${so_out%% *}"
}

# mentions_install TEXT: true when TEXT names a path inside this install.
mentions_install() {
  case $1 in
    *"$prefix/"* | *"$real_prefix/"*) return 0 ;;
    *) return 1 ;;
  esac
}

# home_of USER: that account's home directory.
home_of() {
  ho_entry=$(getent passwd "$1" 2>/dev/null || true)
  if [ -n "$ho_entry" ]; then
    for _ in 1 2 3 4 5; do ho_entry=${ho_entry#*:}; done
    printf '%s\n' "${ho_entry%%:*}"
    return 0
  fi
  if has dscl; then
    ho_entry=$(dscl . -read "/Users/$1" NFSHomeDirectory 2>/dev/null || true)
    if [ -n "$ho_entry" ]; then
      printf '%s\n' "${ho_entry#NFSHomeDirectory: }"
      return 0
    fi
  fi
  return 1
}

# tree_is_ours DIR: true when DIR and everything in it belongs to root or to this user, and
# nothing in it (links aside) is writable by group or others — only then is a program from it
# run (as root it would otherwise run whatever another user put there).
tree_is_ours() {
  [ -d "$1" ] || return 1
  tio_bad=$(find -H "$1" \( \( ! -user 0 ! -user "$uid" \) -o \( ! -type l \( -perm -0020 -o -perm -0002 \) \) \) -print 2>/dev/null | sed -n 1p) || return 1
  [ -z "$tio_bad" ]
}

cleanup() {
  if [ -n "${tmp:-}" ]; then rm -rf "$tmp"; fi
  if [ -n "${stage:-}" ]; then rm -rf "$stage"; fi
}

set_scope() {
  if [ "$system" = 1 ] || [ "$uid" = 0 ]; then
    scope=system
    prefix=/opt/synacl-gateway
    bindir=/usr/local/bin
    other_prefix=$HOME/.local/lib/synacl-gateway
  else
    scope=user
    prefix=$HOME/.local/lib/synacl-gateway
    bindir=$HOME/.local/bin
    other_prefix=/opt/synacl-gateway
  fi
  parent=${prefix%/*}
  real_prefix=$prefix
  if [ -d "$prefix" ]; then real_prefix=$(cd "$prefix" && pwd -P); fi
}

# A running service that uses this install is restarted, so the new version takes over.
restart_service() {
  has systemctl || return 0
  if [ "$uid" = 0 ]; then
    systemctl is-active --quiet "$UNIT" 2>/dev/null || return 0
    if mentions_install "$(systemctl cat "$UNIT" 2>/dev/null || true)"; then
      if systemctl restart "$UNIT"; then say "Restarted the $UNIT service."; else warn "could not restart the $UNIT service (systemctl restart $UNIT)"; fi
    else
      say "The running $UNIT service uses another copy of synacl-gateway; to switch it to this one, run: sgw service install"
    fi
  elif systemctl --user is-active --quiet "$UNIT" 2>/dev/null \
    && mentions_install "$(systemctl --user cat "$UNIT" 2>/dev/null || true)"; then
    if systemctl --user restart "$UNIT"; then say "Restarted the $UNIT user service."; else warn "could not restart the $UNIT user service (systemctl --user restart $UNIT)"; fi
  elif systemctl is-active --quiet "$UNIT" 2>/dev/null; then
    if mentions_install "$(systemctl cat "$UNIT" 2>/dev/null || true)"; then
      say "The $UNIT service still runs the previous version; restart it: sudo systemctl restart $UNIT"
    else
      say "The running $UNIT service uses another copy of synacl-gateway; to switch it to this one, run: sgw service install"
    fi
  fi
}

purge_home() {
  case $1 in */.synacl-gateway) ;; *) return 0 ;; esac
  if [ -d "$1" ]; then
    rm -rf "$1"
    say "Removed $1 (settings, state and buffered readings)"
  fi
}

do_uninstall() {
  if [ ! -e "$prefix" ]; then
    say "synacl-gateway is not installed in $prefix"
    if [ -f "$other_prefix/install-method" ]; then
      if [ "$scope" = user ]; then
        say "It is installed system-wide in $other_prefix; remove that as root: curl -fsSL $INSTALL_URL | sudo sh -s -- --uninstall"
      else
        say "It is installed for a user in $other_prefix; remove that as the user: curl -fsSL $INSTALL_URL | sh -s -- --uninstall"
      fi
    fi
  else
    [ -f "$prefix/install-method" ] || die "$prefix was not created by this installer; not removing it"
    for un_unit in "/etc/systemd/system/$UNIT.service" "$HOME/.config/systemd/user/$UNIT.service"; do
      [ -f "$un_unit" ] || continue
      if mentions_install "$(cat "$un_unit" 2>/dev/null || true)"; then
        case $un_unit in /etc/*) un_cmd="sgw service uninstall" ;; *) un_cmd="sgw service uninstall --user" ;; esac
        die "the systemd unit $un_unit runs this install; remove it first with \"$un_cmd\", then run this again"
      fi
    done
    for un_name in sgw synacl-gateway; do
      if [ -h "$bindir/$un_name" ]; then
        if mentions_install "$(readlink "$bindir/$un_name")"; then
          rm -f "$bindir/$un_name"
          say "Removed $bindir/$un_name"
        else
          say "Left $bindir/$un_name alone: it belongs to another install"
        fi
      fi
    done
    rm -rf "$prefix"
    say "Removed $prefix"
  fi

  if [ "$purge" = 1 ]; then
    purge_home "$HOME/.synacl-gateway"
    if [ "$uid" = 0 ] && [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
      if un_home=$(home_of "$SUDO_USER"); then purge_home "$un_home/.synacl-gateway"; fi
    fi
    if [ -n "${SYNACL_GATEWAY_HOME:-}" ]; then
      say "SYNACL_GATEWAY_HOME is set ($SYNACL_GATEWAY_HOME); that directory was left alone, remove it yourself if you no longer need it"
    fi
  else
    say "Settings and state in ~/.synacl-gateway are kept (add --purge to remove them)"
  fi
}

main() {
  set -eu
  version='@SGW_VERSION@'
  case $version in
    *@*) die "this is the unbuilt template from the repository; use the install.sh attached to a release ($REPO_URL/releases)" ;;
  esac

  system=0
  uninstall=0
  purge=0
  want=$version
  while [ $# -gt 0 ]; do
    case $1 in
      --system) system=1 ;;
      --uninstall) uninstall=1 ;;
      --purge) purge=1 ;;
      --version)
        [ $# -ge 2 ] || usage_error "--version needs a value"
        want=$2
        shift ;;
      --version=*) want=${1#--version=} ;;
      -h | --help) usage; exit 0 ;;
      *) usage_error "unknown option $1" ;;
    esac
    shift
  done
  [ "$purge" = 0 ] || [ "$uninstall" = 1 ] || usage_error "--purge goes with --uninstall"
  want=${want#v}
  if [ "$uninstall" = 0 ] && [ "$want" != "$version" ]; then
    die "this installer carries the checksums of synacl-gateway $version only; for $want use that release's installer: curl -fsSL $REPO_URL/releases/download/v$want/install.sh | sh"
  fi
  [ -n "${HOME:-}" ] || die "HOME is not set"
  uid=$(id -u)
  set_scope

  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM

  if [ "$uninstall" = 1 ]; then
    do_uninstall
    return 0
  fi

  detect_target
  asset_sha256=
  asset_glibc=
  asset_macos=
  asset "$target" || die "synacl-gateway $version has no build for $target; use Docker ($DOCKER_IMAGE) or npm (npm i -g synacl-gateway)"
  check_system

  has tar || die "need tar to unpack the download"
  has sha256sum || has shasum || die "need sha256sum or shasum to verify the download"
  if [ -e "$prefix" ] && [ ! -f "$prefix/install-method" ]; then
    die "$prefix exists and was not created by this installer; move it away, then run this again"
  fi
  mkdir -p "$parent" "$bindir" 2>/dev/null || true
  if [ ! -w "$parent" ] || [ ! -w "$bindir" ]; then
    if [ "$scope" = system ]; then
      die "cannot write to $parent and $bindir; install system-wide as root (curl -fsSL $INSTALL_URL | sudo sh), or for this user without --system"
    fi
    die "cannot write to $parent and $bindir"
  fi
  for name in sgw synacl-gateway; do
    if [ -e "$bindir/$name" ] && [ ! -h "$bindir/$name" ]; then
      die "$bindir/$name exists and is not a link; remove it, then run this again"
    fi
  done

  file=sgw-$version-$target.tar.gz
  base=${SGW_DOWNLOAD_BASE:-$REPO_URL/releases/download/v$version}
  base=${base%/}
  tmp=$(mktemp -d 2>/dev/null) || { tmp=${TMPDIR:-/tmp}/sgw-install.$$; mkdir -m 700 "$tmp"; }

  say "Downloading synacl-gateway $version for $target"
  download "$base/$file" "$tmp/$file" || die "could not download $base/$file"
  got=$(sha256_of "$tmp/$file")
  if [ "$got" != "$asset_sha256" ]; then
    die "checksum mismatch for $file (expected $asset_sha256, got $got): the download is damaged or not the published file; nothing was installed"
  fi

  # Unpack beside the target (same filesystem), check that it runs here, then swap by rename.
  stage=$(mktemp -d "$parent/.synacl-gateway.XXXXXX") || die "cannot create a directory in $parent"
  tar -xzf "$tmp/$file" -C "$stage" || die "could not unpack $file (is gzip installed?)"
  new=$stage/sgw-$version-$target
  if [ ! -x "$new/bin/node" ] || [ ! -f "$new/lib/bin/synacl-gateway.js" ] || [ ! -f "$new/install-method" ]; then
    die "$file does not contain a synacl-gateway build"
  fi
  if ! ran=$("$new/bin/sgw" --version </dev/null 2>"$tmp/run.err"); then
    ran_err=$(sed -n 1,3p "$tmp/run.err")
    case $ran_err in
      *libatomic*) die "the bundled Node.js needs libatomic: install it (sudo apt install libatomic1), then run this again ($ran_err)" ;;
      *GLIBCXX* | *CXXABI* | *libstdc++*) die "this system's C++ runtime is too old for the bundled Node.js; use the Docker image $DOCKER_IMAGE ($ran_err)" ;;
      *) die "the bundled Node.js does not run on this system: $ran_err" ;;
    esac
  fi
  [ "$ran" = "$version" ] || die "the unpacked build says it is version \"$ran\", not $version"

  old=
  had_old=0
  if [ -e "$prefix" ]; then
    had_old=1
    # Ask the previous copy its version only when nobody else could have changed it.
    if tree_is_ours "$prefix"; then
      old=$("$prefix/bin/sgw" --version </dev/null 2>/dev/null || true)
    else
      warn "$prefix contains files owned or writable by another user; its version was not checked (the new copy replaces all of it)"
    fi
    mv "$prefix" "$stage/previous" || die "could not move $prefix aside"
    if ! mv "$new" "$prefix"; then
      mv "$stage/previous" "$prefix" || true
      die "could not move the new version into $prefix; the previous version is still there"
    fi
  else
    mv "$new" "$prefix" || die "could not move the new version into $prefix"
  fi
  rm -rf "$stage"
  stage=
  real_prefix=$(cd "$prefix" && pwd -P)

  for name in sgw synacl-gateway; do
    if [ -h "$bindir/$name" ]; then
      link=$(readlink "$bindir/$name")
      if ! mentions_install "$link"; then say "Replacing $bindir/$name (it pointed to $link)"; fi
      rm -f "$bindir/$name"
    fi
    ln -s "$prefix/bin/$name" "$bindir/$name"
  done

  if [ "$had_old" = 0 ]; then
    say "Installed synacl-gateway $version in $prefix"
  elif [ -z "$old" ]; then
    say "Installed synacl-gateway $version in $prefix, replacing the previous copy"
  elif [ "$old" = "$version" ]; then
    say "Reinstalled synacl-gateway $version in $prefix"
  else
    say "Upgraded synacl-gateway from $old to $version in $prefix"
  fi
  say "Commands: $bindir/sgw, $bindir/synacl-gateway"

  sgw=sgw
  case ":${PATH:-}:" in
    *":$bindir:"*)
      for name in sgw synacl-gateway; do
        found=$(command -v "$name" 2>/dev/null || true)
        if [ -n "$found" ] && [ "$found" != "$bindir/$name" ]; then
          warn "$found comes first on PATH, so \"$name\" runs that copy (an npm install? npm rm -g synacl-gateway)"
        fi
      done ;;
    *)
      sgw=$bindir/sgw
      case ${SHELL:-} in
        */zsh) rc=.zshrc ;;
        */bash) rc=.bashrc ;;
        *) rc=.profile ;;
      esac
      # shellcheck disable=SC2016 # printed for the user's startup file, unexpanded on purpose
      if [ "$scope" = user ]; then entry='$HOME/.local/bin'; else entry=$bindir; fi
      say ""
      say "$bindir is not on this shell's PATH, so the lines below use the full path."
      say "A new login may already pick it up. If \"sgw\" is still not found in a new terminal, add it:"
      say "  echo 'export PATH=\"$entry:\$PATH\"' >> ~/$rc" ;;
  esac

  restart_service

  if [ "$had_old" = 0 ]; then
    say ""
    if [ "$uid" = 0 ]; then say "Next, as the user the gateway should run as (not root):"; else say "Next:"; fi
    say "  link this machine to your Synacl account:   $sgw login"
    if [ "$os" = linux ]; then
      say "  keep it running in the background:          $sgw service install"
    else
      say "  run it (keep it running with launchd):      $sgw run"
    fi
  fi
}

{ main "$@"; }
