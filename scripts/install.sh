#!/usr/bin/env bash
set -euo pipefail

# orc one-line installer (Linux / macOS).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | bash
#
# Re-run the same command to update an existing installation.
#
# Environment variables:
#   REPO         GitHub repo ("owner/name") or full git URL (default: sunzhenkai/orc)
#   REF          git branch, tag, or commit SHA to install (default: main)
#   VERSION      alias for REF ("latest" resolves to main)
#   INSTALL_DIR  directory for the `orc` executable wrapper (default: $HOME/.local/bin)
#   APP_DIR      directory for orc source & build artifacts
#                (default: ${XDG_DATA_HOME:-$HOME/.local/share}/orc, or <prefix>/lib/orc
#                 when INSTALL_DIR is a system */bin path outside $HOME)
#   SOURCE_DIR   optional local checkout path to install from without network clone

REPO="${REPO:-sunzhenkai/orc}"
VERSION="${VERSION:-}"
REF="${REF:-}"
INSTALL_DIR="${INSTALL_DIR:-$HOME/.local/bin}"
APP_DIR="${APP_DIR:-}"
SOURCE_DIR="${SOURCE_DIR:-}"

MANAGED_MARKER=".orc-managed-install"
TMP_ROOT=""
BACKUP_DIR=""

err() {
  echo "error: $*" >&2
  exit 1
}

info() {
  echo "$*"
}

cleanup() {
  if [ -n "$TMP_ROOT" ] && [ -d "$TMP_ROOT" ]; then
    rm -rf "$TMP_ROOT"
  fi
}

trap cleanup EXIT

detect_os() {
  case "$(uname -s)" in
    Linux) echo "linux" ;;
    Darwin) echo "darwin" ;;
    *) err "unsupported operating system: $(uname -s)" ;;
  esac
}

shell_quote() {
  local s="$1"
  printf "'%s'" "${s//\'/\'\\\'\'}"
}

node_version_ok() {
  local node_bin="$1"
  local raw ver major minor
  raw="$("$node_bin" -v 2>/dev/null || true)"
  ver="${raw#v}"
  [ -n "$ver" ] || return 1
  major="${ver%%.*}"
  minor="${ver#*.}"
  minor="${minor%%.*}"
  case "$major" in ''|*[!0-9]*) return 1 ;; esac
  case "$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 13 ]; }
}

ensure_node() {
  local cand
  if command -v node >/dev/null 2>&1; then
    cand="$(command -v node)"
    if node_version_ok "$cand"; then
      NODE_BIN="$cand"
      return 0
    fi
  fi

  local extra_dirs=(
    "$HOME/.local/share/mise/shims"
    "$HOME/.asdf/shims"
    "$HOME/.volta/bin"
    "$HOME/.fnm/current/bin"
    "/opt/homebrew/bin"
    "/usr/local/bin"
  )
  local dir
  for dir in "${extra_dirs[@]}"; do
    if [ -x "${dir}/node" ] && node_version_ok "${dir}/node"; then
      export PATH="${dir}:${PATH}"
      NODE_BIN="${dir}/node"
      return 0
    fi
  done

  if command -v node >/dev/null 2>&1; then
    err "Node.js >= 22.13.0 is required (found $(node -v) at $(command -v node)); orc uses built-in node:sqlite"
  else
    err "Node.js >= 22.13.0 is required but 'node' was not found in PATH"
  fi
}

resolve_pnpm_runner() {
  if command -v pnpm >/dev/null 2>&1; then
    PNPM_MODE="pnpm"
  elif command -v corepack >/dev/null 2>&1; then
    PNPM_MODE="corepack"
  elif command -v npx >/dev/null 2>&1; then
    PNPM_MODE="npx"
  else
    err "pnpm is required (and neither corepack nor npx was found); install pnpm >= 10 and retry"
  fi
}

run_pnpm() {
  case "$PNPM_MODE" in
    pnpm)
      CI=true pnpm "$@" < /dev/null
      ;;
    corepack)
      CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm "$@" < /dev/null
      ;;
    npx)
      CI=true npx --yes pnpm@10 "$@" < /dev/null
      ;;
  esac
}

resolve_ref() {
  if [ -n "$REF" ]; then
    echo "$REF"
  elif [ -n "$VERSION" ] && [ "$VERSION" != "latest" ]; then
    echo "$VERSION"
  else
    echo "main"
  fi
}

resolve_repo_url() {
  case "$REPO" in
    http://* | https://* | ssh://* | git@* | file://*)
      echo "$REPO"
      ;;
    *)
      echo "https://github.com/${REPO}.git"
      ;;
  esac
}

resolve_app_dir() {
  if [ -n "$APP_DIR" ]; then
    echo "${APP_DIR%/}"
    return 0
  fi

  local clean_install="${INSTALL_DIR%/}"
  local clean_home="${HOME%/}"
  case "$clean_install" in
    "${clean_home}" | "${clean_home}/"*)
      echo "${XDG_DATA_HOME:-$HOME/.local/share}/orc"
      ;;
    */bin)
      echo "${clean_install%/bin}/lib/orc"
      ;;
    *)
      echo "${XDG_DATA_HOME:-$HOME/.local/share}/orc"
      ;;
  esac
}

ensure_writable_dir() {
  local target="$1"
  local hint="$2"
  if [ -d "$target" ]; then
    [ -w "$target" ] || err "no write permission for ${target}; ${hint}"
  else
    if ! mkdir -p "$target" 2>/dev/null; then
      err "cannot create ${target}; ${hint}"
    fi
  fi
}

check_app_dir_safety() {
  local dir="$1"
  if [ -d "$dir" ] && [ ! -f "${dir}/${MANAGED_MARKER}" ]; then
    # Allow empty directory; refuse overwriting an unmanaged non-empty directory.
    if [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
      err "refusing to overwrite unmanaged directory ${dir}; choose another APP_DIR or remove it first"
    fi
  fi
}

path_contains_dir() {
  local dir="$1"
  case ":${PATH}:" in
    *":${dir}:"*) return 0 ;;
    *) return 1 ;;
  esac
}

stage_from_local() {
  local src="$1"
  local dest="$2"
  [ -f "${src}/package.json" ] || err "SOURCE_DIR does not look like an orc repository: ${src}"
  info "Copying orc source from ${src}..."
  mkdir -p "$dest"
  tar \
    --exclude='.git' \
    --exclude='node_modules' \
    --exclude='dist' \
    --exclude='coverage' \
    -cf - -C "$src" . | tar -xf - -C "$dest"
}

stage_from_git() {
  local repo_url="$1"
  local ref="$2"
  local dest="$3"
  info "Cloning ${repo_url} (${ref})..."
  if ! git clone --depth 1 --branch "$ref" "$repo_url" "$dest" < /dev/null 2>/dev/null; then
    rm -rf "$dest"
    mkdir -p "$dest"
    git -C "$dest" init -q < /dev/null
    git -C "$dest" remote add origin "$repo_url" < /dev/null
    git -C "$dest" fetch --depth 1 origin "$ref" < /dev/null
    git -C "$dest" checkout -q --force FETCH_HEAD < /dev/null
  fi
}

stage_from_tarball() {
  local ref="$1"
  local dest="$2"
  case "$REPO" in
    http://* | https://* | ssh://* | git@* | file://*)
      err "git is required to install from custom REPO URL: ${REPO}"
      ;;
  esac
  command -v curl >/dev/null 2>&1 || err "required command not found: curl (or install git)"
  command -v tar >/dev/null 2>&1 || err "required command not found: tar"
  local tarball_url="https://github.com/${REPO}/archive/${ref}.tar.gz"
  local archive="${TMP_ROOT}/orc.tar.gz"
  info "Downloading ${tarball_url}..."
  curl -fsSL "$tarball_url" -o "$archive" < /dev/null
  mkdir -p "$dest"
  tar -xzf "$archive" --strip-components=1 -C "$dest"
}

try_update_git_in_place() {
  local app_dir="$1"
  local repo_url="$2"
  local ref="$3"
  [ -d "${app_dir}/.git" ] || return 1
  [ -f "${app_dir}/${MANAGED_MARKER}" ] || return 1
  command -v git >/dev/null 2>&1 || return 1

  local current_url
  current_url="$(git -C "$app_dir" remote get-url origin 2>/dev/null || true)"
  [ "$current_url" = "$repo_url" ] || return 1

  info "Updating existing orc checkout in ${app_dir} (${ref})..."
  if ! git -C "$app_dir" fetch --depth 1 origin "$ref" < /dev/null; then
    return 1
  fi
  git -C "$app_dir" checkout -q --force FETCH_HEAD < /dev/null
  git -C "$app_dir" clean -fd -e node_modules -e "$MANAGED_MARKER" < /dev/null
  return 0
}

install_and_build() {
  local work_dir="$1"
  info "Installing dependencies via ${PNPM_MODE}..."
  if ! (cd "$work_dir" && run_pnpm install --frozen-lockfile); then
    info "Retrying dependency install without --frozen-lockfile..."
    (cd "$work_dir" && run_pnpm install)
  fi
  info "Building orc..."
  (cd "$work_dir" && run_pnpm build)
  [ -f "${work_dir}/dist/cli/bin.js" ] || err "build succeeded but dist/cli/bin.js was not generated"
}

write_managed_marker() {
  local dir="$1"
  local source_label="$2"
  local ref="$3"
  cat > "${dir}/${MANAGED_MARKER}" <<EOF
source=${source_label}
ref=${ref}
installed_at=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
EOF
}

write_wrapper() {
  local bin_path="$1"
  local app_dir="$2"
  local node_bin="$3"
  local tmp_bin="${TMP_ROOT}/orc.wrapper"
  local q_app q_node
  q_app="$(shell_quote "$app_dir")"
  q_node="$(shell_quote "$node_bin")"

  cat > "$tmp_bin" <<EOF
#!/usr/bin/env bash
set -euo pipefail

APP_DIR=${q_app}
CAPTURED_NODE=${q_node}

node_is_supported() {
  local bin="\$1"
  [ -x "\$bin" ] || return 1
  local raw ver major minor
  raw="\$("\$bin" -v 2>/dev/null || true)"
  ver="\${raw#v}"
  [ -n "\$ver" ] || return 1
  major="\${ver%%.*}"
  minor="\${ver#*.}"
  minor="\${minor%%.*}"
  case "\$major" in ''|*[!0-9]*) return 1 ;; esac
  case "\$minor" in ''|*[!0-9]*) return 1 ;; esac
  [ "\$major" -gt 22 ] || { [ "\$major" -eq 22 ] && [ "\$minor" -ge 13 ]; }
}

NODE_BIN="\${ORC_NODE_BIN:-}"
if [ -z "\$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then
    cand="\$(command -v node)"
    if [ "\$cand" = "\$CAPTURED_NODE" ] || node_is_supported "\$cand"; then
      NODE_BIN="\$cand"
    fi
  fi
  if [ -z "\$NODE_BIN" ] && [ -x "\$CAPTURED_NODE" ]; then
    NODE_BIN="\$CAPTURED_NODE"
  fi
fi

if [ -z "\$NODE_BIN" ]; then
  echo "error: orc requires Node.js >= 22.13.0 (add node to PATH or set ORC_NODE_BIN)" >&2
  exit 1
fi

exec "\$NODE_BIN" "\${APP_DIR}/dist/cli/bin.js" "\$@"
EOF

  if ! install -m 755 "$tmp_bin" "$bin_path" 2>/dev/null; then
    err "failed to install ${bin_path}; try: curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | sudo INSTALL_DIR=${INSTALL_DIR} bash"
  fi
}

main() {
  detect_os >/dev/null
  ensure_node
  resolve_pnpm_runner

  local ref repo_url app_dir app_parent perm_hint
  ref="$(resolve_ref)"
  repo_url="$(resolve_repo_url)"
  app_dir="$(resolve_app_dir)"
  app_parent="$(dirname "$app_dir")"
  perm_hint="try: curl -fsSL https://raw.githubusercontent.com/sunzhenkai/orc/main/scripts/install.sh | sudo INSTALL_DIR=${INSTALL_DIR} bash"

  ensure_writable_dir "$INSTALL_DIR" "$perm_hint"
  ensure_writable_dir "$app_parent" "$perm_hint"
  check_app_dir_safety "$app_dir"

  TMP_ROOT="$(mktemp -d "${app_parent}/.orc-install-XXXXXX")"

  local in_place=0
  local source_label="$repo_url"
  if [ -n "$SOURCE_DIR" ]; then
    source_label="local:${SOURCE_DIR}"
    stage_from_local "$SOURCE_DIR" "${TMP_ROOT}/app"
  elif try_update_git_in_place "$app_dir" "$repo_url" "$ref"; then
    in_place=1
  elif command -v git >/dev/null 2>&1; then
    stage_from_git "$repo_url" "$ref" "${TMP_ROOT}/app"
  else
    stage_from_tarball "$ref" "${TMP_ROOT}/app"
  fi

  if [ "$in_place" -eq 1 ]; then
    install_and_build "$app_dir"
    write_managed_marker "$app_dir" "$source_label" "$ref"
  else
    local staging="${TMP_ROOT}/app"
    install_and_build "$staging"
    write_managed_marker "$staging" "$source_label" "$ref"

    if [ -d "$app_dir" ]; then
      BACKUP_DIR="${TMP_ROOT}/backup"
      mv "$app_dir" "$BACKUP_DIR"
    fi
    if ! mv "$staging" "$app_dir"; then
      if [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ]; then
        mv "$BACKUP_DIR" "$app_dir" || true
      fi
      err "failed to move built orc into ${app_dir}"
    fi
  fi

  local bin_path="${INSTALL_DIR%/}/orc"
  write_wrapper "$bin_path" "$app_dir" "$NODE_BIN"

  local installed_ver
  installed_ver="$("$bin_path" --version 2>/dev/null || true)"
  if [ -n "$installed_ver" ]; then
    info "Installed orc ${installed_ver} to ${bin_path} (app: ${app_dir})"
  else
    info "Installed orc to ${bin_path} (app: ${app_dir})"
  fi

  if ! path_contains_dir "${INSTALL_DIR%/}"; then
    info ""
    info "Note: ${INSTALL_DIR%/} is not in your PATH."
    info "Add it with:"
    info "  export PATH=\"${INSTALL_DIR%/}:\$PATH\""
    info "Or add the line above to your shell profile (~/.bashrc, ~/.zshrc, etc.)."
  fi
}

main "$@"
