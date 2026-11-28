#!/usr/bin/env bash
set -euo pipefail

repo_dir=$(cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
tauri_dir="$repo_dir/apps/desktop/src-tauri"
platform=$(uname -s)
legacy_target="$tauri_dir/target"
if [[ $platform == Darwin ]]; then
  target_dir="$HOME/Library/Caches/OrchestraTeX/target"
else
  target_dir="$legacy_target"
fi
watch_copy="$HOME/Library/Application Support/OrchestraTeX/rust-disk.sh"
target_max_gib=${ORCHESTRATEX_TARGET_MAX_GIB:-6}
free_min_gib=${ORCHESTRATEX_FREE_MIN_GIB:-8}
agent_label=com.orchestratex.diskwatch
agent_plist="$HOME/Library/LaunchAgents/$agent_label.plist"

# launchd starts with a minimal PATH. Keep these fallbacks behind the caller's tools.
export PATH="$PATH:${CARGO_HOME:-$HOME/.cargo}/bin:/opt/homebrew/bin:/usr/local/bin"

fail() {
  printf 'rust-disk: %s\n' "$*" >&2
  exit 1
}

check_target() {
  [[ ! -L "$(dirname -- "$target_dir")" ]] || fail "Refusing linked target parent."
  [[ ! -L "$target_dir" ]] || fail "Refusing to follow symlink: $target_dir"
  [[ ! -e "$target_dir" || -d "$target_dir" ]] || fail "Not a directory: $target_dir"
}

check_thresholds() {
  local value
  for value in "$target_max_gib" "$free_min_gib"; do
    [[ $value =~ ^[0-9]{1,9}$ ]] || fail 'Disk thresholds must be nonnegative whole GiB values.'
  done
}

size_kib() {
  if [[ -e $1 || -L $1 ]]; then
    du -sk -- "$1" | awk 'NR == 1 { print $1 }'
  else
    printf '0\n'
  fi
}

free_kib() {
  df -Pk "$HOME" | awk 'NR == 2 { print $4 }'
}

format_kib() {
  awk -v kib="$1" 'BEGIN { if (kib >= 1048576) printf "%.2f GiB", kib / 1048576; else printf "%.2f MiB", kib / 1024 }'
}

report() {
  printf '%-18s %s\n' \
    'target' "$(format_kib "$(size_kib "$target_dir")")" \
    'target/debug' "$(format_kib "$(size_kib "$target_dir/debug")")" \
    'target/release' "$(format_kib "$(size_kib "$target_dir/release")")" \
    'Cargo registry' "$(format_kib "$(size_kib "${CARGO_HOME:-$HOME/.cargo}/registry")")" \
    'Free space' "$(format_kib "$(free_kib)")"
}

lock_target() {
  # Lock the Tauri directory itself, so cargo clean can remove target/ safely.
  if [[ $platform == Darwin ]]; then
    mkdir -p -- "$(dirname -- "$target_dir")"
    exec 9<"$(dirname -- "$target_dir")"
    /usr/bin/perl -MFcntl=:flock -e 'open(my $lock, "<&=9") or die $!; exit !flock($lock, LOCK_EX | LOCK_NB)'
  fi
}

cargo_running() {
  [[ $platform == Darwin ]] && /usr/bin/pgrep -q -u "$(id -u)" -x 'cargo|rustc|cargo-sweep'
}

clean_cargo() (
  cd -- "$tauri_dir"
  # Override both Cargo directories, including values from a user's Cargo config.
  export CARGO_TARGET_DIR="$target_dir" CARGO_BUILD_BUILD_DIR="$target_dir"
  export CARGO_CACHE_AUTO_CLEAN_FREQUENCY=never
  cargo "$@"
)

clean_rust() {
  [[ ! -d "$target_dir" ]] || clean_cargo clean
}

clean_stale() {
  [[ -d "$target_dir" ]] || return 0
  local link
  # cargo-sweep walks every profile and target directory, including build/native.
  # Inspect the full tree without following links before handing it to the sweeper.
  link=$(find "$target_dir" -type l -print -quit) || fail 'Could not inspect the Rust target.'
  if [[ -n $link ]]; then
    printf 'Rust target contains a symlink. Running cargo clean.\n'
    clean_rust
  elif command -v cargo-sweep >/dev/null; then
    clean_cargo sweep --time 7
  else
    printf 'Selective Rust cleanup unavailable. Running cargo clean.\n'
    clean_rust
  fi
}

trim_bundle() {
  local entry
  for entry in "$1"/*; do
    if [[ -d $entry && ! -L $entry ]]; then
      [[ $entry == *.app ]] || trim_bundle "$entry"
    elif [[ $entry != *.dmg || ! -f $entry || -L $entry ]]; then
      rm -f -- "$entry"
    fi
  done
  local remaining=("$1"/*)
  if [[ ${#remaining[@]} == 0 ]]; then
    rmdir -- "$1"
  fi
}

is_host_release() {
  local arg
  [[ $platform == Darwin && ${CARGO_TARGET_DIR:-$target_dir} == "$target_dir" ]] || return 1
  [[ -z ${CARGO_BUILD_TARGET:-} && ${CARGO_BUILD_BUILD_DIR:-$target_dir} == "$target_dir" ]] || return 1
  for arg in "$@"; do
    case "$arg" in
      # Short options can be clustered or have their values attached.
      -[!-]*|--debug|--no-bundle|--|\
      --target|--target=*|--config|--config=*|--runner|--runner=*|\
      --bundles|--bundles=*|--features|--features=*|--profile|--profile=*|\
      --target-dir|--target-dir=*|--build-dir|--build-dir=*)
        return 1 ;;
    esac
  done
}

clean_release() (
  is_host_release "$@" || return 0
  local release_dir="$target_dir/release" entry
  [[ ! -L $release_dir ]] || fail "Refusing to follow symlink: $release_dir"
  [[ -d $release_dir/bundle && ! -L $release_dir/bundle ]] || return 0
  local bundle
  bundle=$(find "$release_dir/bundle" \( -type d -name '*.app' -o -type f -name '*.dmg' \) -print -quit)
  [[ -n $bundle ]] || return 0
  shopt -s dotglob nullglob
  for entry in "$release_dir"/*; do
    if [[ $entry == "$release_dir/bundle" && -d $entry && ! -L $entry ]]; then
      trim_bundle "$entry"
    else
      rm -rf -- "$entry"
    fi
  done
)

over_budget() {
  (( $1 > 10#$target_max_gib * 1048576 || $2 < 10#$free_min_gib * 1048576 ))
}

guard() {
  local before after free freed message
  if [[ $platform == Darwin && $action != watch && -d $legacy_target && ! -L $legacy_target ]]; then
    rm -rf -- "$legacy_target"
  fi
  before=$(size_kib "$target_dir")
  free=$(free_kib)
  if ! over_budget "$before" "$free"; then
    return 0
  fi
  printf 'Rust disk budget exceeded (%s in target, %s free).\n' "$(format_kib "$before")" "$(format_kib "$free")"
  if [[ ! -d $target_dir ]]; then
    printf 'No Rust target directory to clean.\n'
    return 0
  fi

  if [[ $action == watch ]]; then
    rm -rf -- "$target_dir"
  elif ! clean_stale; then
    printf 'Rust stale cleanup failed. Checking the disk budget again.\n' >&2
  fi
  after=$(size_kib "$target_dir")
  free=$(free_kib)
  if [[ -d $target_dir ]] && over_budget "$after" "$free"; then
    clean_rust
    after=$(size_kib "$target_dir")
    free=$(free_kib)
  fi
  freed=$((before - after))
  message="Freed $(format_kib "$freed") from the Rust target directory. $(format_kib "$free") free on disk."
  printf '%s\n' "$message"
  if [[ ${1:-} == --notify ]] && (( freed > 0 )); then
    /usr/bin/osascript -e 'on run argv' \
      -e 'display notification (item 1 of argv) with title "OrchestraTeX disk cleanup"' \
      -e 'end run' "$message"
  fi
}

setup_build() {
  export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$target_dir}"
  if [[ ! ${RUSTC_WRAPPER+x} ]] && command -v sccache >/dev/null; then
    export RUSTC_WRAPPER=sccache
  fi
  export SCCACHE_CACHE_SIZE=5G
}

build_bundles() (
  if ! is_host_release "$@"; then
    "$@"
    return
  fi

  local marker built release_dir="$target_dir/release"
  mkdir -p -- "$target_dir"
  marker=$(mktemp "$target_dir/.bundle-start.XXXXXX")
  trap 'rm -f -- "$marker"' EXIT
  "$@"
  check_target
  [[ ! -L $release_dir && ! -L $release_dir/bundle ]] || fail 'Refusing linked release directories.'
  [[ -d $release_dir/bundle ]] || return 0
  built=$(find "$release_dir/bundle" -newer "$marker" \( -type d -name '*.app' -o -type f -name '*.dmg' \) -print -quit)
  [[ -n $built ]] || return 0
  clean_release "$@"
)

install_watch() {
  [[ $platform == Darwin ]] || fail 'The disk watchdog requires macOS.'
  local domain="gui/$(id -u)" name
  mkdir -p -- "$(dirname -- "$agent_plist")" "$(dirname -- "$watch_copy")"
  cp -- "${BASH_SOURCE[0]}" "$watch_copy"
  if launchctl print "$domain/$agent_label" >/dev/null 2>&1; then
    launchctl bootout "$domain/$agent_label"
  fi
  [[ ! -L $agent_plist ]] || fail "Refusing to write through symlink: $agent_plist"
  plutil -create xml1 "$agent_plist"
  plutil -insert Label -string "$agent_label" "$agent_plist"
  plutil -insert StartInterval -integer 3600 "$agent_plist"
  plutil -insert ProgramArguments -json '["/bin/bash"]' "$agent_plist"
  plutil -insert ProgramArguments.1 -string "$watch_copy" "$agent_plist"
  plutil -insert ProgramArguments.2 -string watch "$agent_plist"
  plutil -insert EnvironmentVariables -dictionary "$agent_plist"
  for name in ORCHESTRATEX_TARGET_MAX_GIB ORCHESTRATEX_FREE_MIN_GIB; do
    if [[ -n ${!name:-} ]]; then
      plutil -insert "EnvironmentVariables.$name" -string "${!name}" "$agent_plist"
    fi
  done
  launchctl bootstrap "$domain" "$agent_plist"
  printf 'Installed hourly disk watchdog: %s\n' "$agent_plist"
}

uninstall_watch() {
  [[ $platform == Darwin ]] || fail 'The disk watchdog requires macOS.'
  local service="gui/$(id -u)/$agent_label"
  if launchctl print "$service" >/dev/null 2>&1; then
    launchctl bootout "$service"
  fi
  rm -f -- "$agent_plist"
  printf 'Removed disk watchdog: %s\n' "$agent_plist"
}

action=${1:-}
case "$action" in
  setup) printf 'Add this line to your shell profile for manual Cargo commands:\nexport CARGO_TARGET_DIR="%s"\n' "$target_dir" ;;
  watch-install) check_thresholds; install_watch ;;
  watch-uninstall) uninstall_watch ;;
  report) check_target; report ;;
  guard|watch|clean|stale|release|run|bundle)
    shift
    check_target
    if ! lock_target || cargo_running; then
      case "$action" in
        guard|watch) printf 'Rust disk cleanup deferred while a build or cleanup is active.\n'; exit 0 ;;
        *) fail 'A Rust build or cleanup is already active.' ;;
      esac
    fi
    case "$action" in
      guard) check_thresholds; guard ;;
      watch) check_thresholds; guard --notify ;;
      clean) clean_rust ;;
      stale) clean_stale ;;
      release) clean_release "$@" ;;
      run|bundle)
        check_thresholds
        guard
        setup_build
        if [[ $action == bundle ]]; then
          build_bundles "$@"
        else
          exec "$@"
        fi
        ;;
    esac
    ;;
  *) fail 'Usage: rust-disk.sh {report|guard|clean|stale|release|watch-install|watch-uninstall}' ;;
esac
