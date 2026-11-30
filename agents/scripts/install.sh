#!/usr/bin/env bash
set -euo pipefail

# MiSub Master / Worker Agent Standalone Linux Installer (systemd)
# Subcommands:
#   worker      Install/upgrade MiSub Worker Agent (+ Xray, optional sing-box)
#   master      Install/upgrade MiSub Master Agent
#   uninstall   Remove systemd services and installed binaries

REPO="${MISUB_REPO:-wkwbk/MiSub}"
VERSION="${MISUB_VERSION:-latest}"
GITHUB_PROXY="${MISUB_GITHUB_PROXY:-}"
TMP_DIRS=()

cleanup_tmp_dirs() {
  if [[ ${#TMP_DIRS[@]} -eq 0 ]]; then
    return
  fi
  local d
  for d in "${TMP_DIRS[@]}"; do
    [[ -n "$d" ]] && rm -rf "$d"
  done
}
trap cleanup_tmp_dirs EXIT

log_info() {
  printf '[misub-install] %s\n' "$*"
}

log_err() {
  printf '[misub-install] ERROR: %s\n' "$*" >&2
}

usage() {
  cat <<'EOF'
Usage:
  install.sh worker [options]
  install.sh master [options]
  install.sh uninstall [worker|master|all] [--purge]

Worker options:
  --master <url>           Master Agent URL (required, e.g. https://master.example.com)
  --token <token>          Worker authentication token (required)
  --id <id>                Unique Worker ID (default: worker-<hostname>)
  --name <name>            Display name (default: <hostname>)
  --region <tag>           Region tag (default: AUTO)
  --public-host <host>     Public IP or domain for share links (default: auto-detect IPv4)
  --with-singbox           Install sing-box alongside xray for Hysteria2 / TUIC v5
  --skip-xray              Skip xray-core auto installation
  --dry-run                Run worker-agent in --dry-run mode (write configs only)
  --repo <owner/repo>      GitHub repository (default: wkwbk/MiSub)
  --version <latest|tag>   Agent release tag (default: latest agent-v*)
  --github-proxy <prefix>  Optional GitHub proxy URL prefix (e.g. https://gh-proxy.com/)

Master options:
  --listen <addr:port>     HTTP listen address (default: 127.0.0.1:18080)
  --token <token>          Admin/Worker Bearer token (default: auto-generate 32-char hex)
  --worker-token <token>   Optional separate Worker token
  --data-dir <dir>         State directory (default: /var/lib/misub-master)
  --core-bin <path>        Optional probe core path (sing-box or mihomo)
  --repo <owner/repo>      GitHub repository (default: wkwbk/MiSub)
  --version <latest|tag>   Agent release tag (default: latest agent-v*)
  --github-proxy <prefix>  Optional GitHub proxy URL prefix

Uninstall options:
  worker | master | all    Component to uninstall (default: all)
  --purge                  Also remove /etc/misub-* config directories and master state
EOF
}

require_root() {
  if [[ "$(id -u)" -ne 0 ]]; then
    log_err "Please run as root (or prefix with sudo)."
    exit 1
  fi
}

require_systemd() {
  if ! command -v systemctl >/dev/null 2>&1; then
    log_err "systemctl is required on Linux hosts to manage agent services."
    exit 1
  fi
}

detect_arch() {
  local raw
  raw="$(uname -m)"
  case "$raw" in
    x86_64|amd64)
      printf 'amd64'
      ;;
    aarch64|arm64)
      printf 'arm64'
      ;;
    *)
      log_err "Unsupported architecture: $raw (supported: x86_64/amd64, aarch64/arm64)"
      exit 1
      ;;
  esac
}

gh_url() {
  local raw="$1"
  local prefix="$GITHUB_PROXY"
  prefix="${prefix#"${prefix%%[![:space:]]*}"}"
  prefix="${prefix%"${prefix##*[![:space:]]}"}"
  if [[ -z "$prefix" ]]; then
    printf '%s' "$raw"
    return
  fi
  if [[ "${prefix: -1}" != "/" ]]; then
    prefix="${prefix}/"
  fi
  printf '%s%s' "$prefix" "$raw"
}

resolve_agent_tag() {
  if [[ "$VERSION" != "latest" && -n "$VERSION" ]]; then
    printf '%s' "$VERSION"
    return
  fi
  local api_url="https://api.github.com/repos/${REPO}/releases?per_page=30"
  local tag=""
  tag="$(
    curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: misub-installer" "$api_url" 2>/dev/null \
      | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"agent-v[^"]+"' \
      | head -n 1 \
      | sed -E 's/.*"tag_name"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/' || true
  )"
  if [[ -z "$tag" ]]; then
    log_err "Could not auto-detect an agent-v* release in ${REPO}."
    log_err "Publish a tag matching agent-v* first or specify --version <agent-vX.Y.Z>."
    exit 1
  fi
  printf '%s' "$tag"
}

download_and_verify() {
  local tag="$1"
  local asset_name="$2"
  local dest_path="$3"

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  TMP_DIRS+=("$tmp_dir")

  local bin_url checksum_url
  bin_url="$(gh_url "https://github.com/${REPO}/releases/download/${tag}/${asset_name}")"
  checksum_url="$(gh_url "https://github.com/${REPO}/releases/download/${tag}/checksums.txt")"

  log_info "Downloading ${asset_name} (${tag})..."
  curl -fSL --retry 3 --connect-timeout 15 -o "${tmp_dir}/${asset_name}" "$bin_url"

  if command -v sha256sum >/dev/null 2>&1; then
    if curl -fsSL --connect-timeout 10 -o "${tmp_dir}/checksums.txt" "$checksum_url" 2>/dev/null; then
      local expected_hash actual_hash
      expected_hash="$(awk -v name="$asset_name" '$2 == name { print $1; exit }' "${tmp_dir}/checksums.txt" || true)"
      if [[ -n "$expected_hash" ]]; then
        actual_hash="$(sha256sum "${tmp_dir}/${asset_name}" | awk '{ print $1 }')"
        if [[ "$expected_hash" != "$actual_hash" ]]; then
          log_err "SHA256 checksum mismatch for ${asset_name}: expected ${expected_hash}, got ${actual_hash}"
          exit 1
        fi
        log_info "SHA256 verified for ${asset_name}."
      fi
    fi
  fi

  install -m 0755 "${tmp_dir}/${asset_name}" "${dest_path}"
}

detect_public_ipv4() {
  local ip=""
  local endpoint
  for endpoint in "https://api.ipify.org" "https://ifconfig.me" "https://ipv4.icanhazip.com"; do
    ip="$(curl -4fsSL --max-time 5 "$endpoint" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      printf '%s' "$ip"
      return
    fi
  done
  return 1
}

install_xray() {
  local arch="$1"
  local asset_dir="/usr/local/share/xray"
  mkdir -p "$asset_dir"

  local has_bin="false"
  local has_geo="false"
  if command -v xray >/dev/null 2>&1 || [[ -x /usr/local/bin/xray ]]; then
    has_bin="true"
  fi
  if [[ -s "${asset_dir}/geoip.dat" && -s "${asset_dir}/geosite.dat" ]]; then
    has_geo="true"
  fi
  if [[ "$has_bin" == "true" && "$has_geo" == "true" ]]; then
    log_info "xray binary and geodata already present, skipping install."
    return
  fi

  local asset=""
  case "$arch" in
    amd64) asset="Xray-linux-64.zip" ;;
    arm64) asset="Xray-linux-arm64-v8a.zip" ;;
  esac

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  TMP_DIRS+=("$tmp_dir")

  local url
  url="$(gh_url "https://github.com/XTLS/Xray-core/releases/latest/download/${asset}")"
  log_info "Installing xray-core & geodata (${asset})..."
  curl -fSL --retry 3 --connect-timeout 15 -o "${tmp_dir}/xray.zip" "$url"

  if command -v unzip >/dev/null 2>&1; then
    unzip -oq "${tmp_dir}/xray.zip" -d "${tmp_dir}/out"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -m zipfile -e "${tmp_dir}/xray.zip" "${tmp_dir}/out"
  else
    log_err "Neither unzip nor python3 is installed to extract ${asset}."
    exit 1
  fi

  if [[ "$has_bin" != "true" ]]; then
    local bin_src
    bin_src="$(find "${tmp_dir}/out" -type f -name 'xray' | head -n 1 || true)"
    if [[ -z "$bin_src" ]]; then
      log_err "Could not locate xray binary inside ${asset}."
      exit 1
    fi
    install -m 0755 "$bin_src" /usr/local/bin/xray
    log_info "Installed /usr/local/bin/xray."
  fi

  local dat_name dat_src
  for dat_name in geoip.dat geosite.dat; do
    dat_src="$(find "${tmp_dir}/out" -type f -name "$dat_name" | head -n 1 || true)"
    if [[ -n "$dat_src" ]]; then
      install -m 0644 "$dat_src" "${asset_dir}/${dat_name}"
    fi
  done
  log_info "Installed geodata files into ${asset_dir}."
}

install_singbox() {
  local arch="$1"
  if command -v sing-box >/dev/null 2>&1 || [[ -x /usr/local/bin/sing-box ]]; then
    log_info "sing-box binary already present, skipping install."
    return
  fi

  local api_url="https://api.github.com/repos/SagerNet/sing-box/releases/latest"
  local dl_url=""
  dl_url="$(
    curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: misub-installer" "$api_url" 2>/dev/null \
      | grep -oE "https://github\\.com/SagerNet/sing-box/releases/download/[^\"]+linux-${arch}\\.tar\\.gz" \
      | grep -vE 'fips|musl|legacy|with-lwip' \
      | head -n 1 || true
  )"
  if [[ -z "$dl_url" ]]; then
    log_err "Failed to locate sing-box linux-${arch}.tar.gz release URL."
    exit 1
  fi

  local tmp_dir
  tmp_dir="$(mktemp -d)"
  TMP_DIRS+=("$tmp_dir")

  log_info "Installing sing-box (${arch})..."
  curl -fSL --retry 3 --connect-timeout 15 -o "${tmp_dir}/sing-box.tar.gz" "$(gh_url "$dl_url")"
  tar -xzf "${tmp_dir}/sing-box.tar.gz" -C "$tmp_dir"

  local bin_src
  bin_src="$(find "$tmp_dir" -type f -name 'sing-box' | head -n 1 || true)"
  if [[ -z "$bin_src" ]]; then
    log_err "Could not locate sing-box binary inside archive."
    exit 1
  fi
  install -m 0755 "$bin_src" /usr/local/bin/sing-box
  log_info "Installed /usr/local/bin/sing-box."
}

generate_random_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

sanitize_id_slug() {
  local raw="${1:-}"
  printf '%s' "$raw" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's/[^a-z0-9-]+/-/g; s/-+/-/g; s/^-+//; s/-+$//' \
    | cut -c1-24
}

build_default_worker_id() {
  local worker_name="${1:-}"
  local host_name="${2:-}"
  local public_host="${3:-}"

  local slug
  slug="$(sanitize_id_slug "$worker_name")"
  if [[ -z "$slug" ]]; then
    slug="$(sanitize_id_slug "$host_name")"
  fi
  if [[ -z "$slug" ]]; then
    slug="node"
  fi

  local machine_id=""
  if [[ -r /etc/machine-id ]]; then
    machine_id="$(tr -d ' \r\n' </etc/machine-id 2>/dev/null || true)"
  elif [[ -r /var/lib/dbus/machine-id ]]; then
    machine_id="$(tr -d ' \r\n' </var/lib/dbus/machine-id 2>/dev/null || true)"
  fi

  local seed="${machine_id}|${public_host}|${worker_name}"
  local suffix=""
  if command -v sha256sum >/dev/null 2>&1; then
    suffix="$(printf '%s' "$seed" | sha256sum | cut -c1-6)"
  elif command -v shasum >/dev/null 2>&1; then
    suffix="$(printf '%s' "$seed" | shasum -a 256 | cut -c1-6)"
  elif command -v md5sum >/dev/null 2>&1; then
    suffix="$(printf '%s' "$seed" | md5sum | cut -c1-6)"
  else
    suffix="$(generate_random_token | cut -c1-6)"
  fi

  printf 'worker-%s-%s' "$slug" "$suffix"
}

cmd_worker() {
  require_root
  require_systemd

  local host_name
  host_name="$(hostname)"
  local master_url=""
  local token=""
  local worker_id=""
  local worker_name="${host_name}"
  local region="AUTO"
  local public_host=""
  local with_singbox="false"
  local skip_xray="false"
  local dry_run="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --master)
        master_url="${2:-}"; shift 2 ;;
      --token)
        token="${2:-}"; shift 2 ;;
      --id)
        worker_id="${2:-}"; shift 2 ;;
      --name)
        worker_name="${2:-}"; shift 2 ;;
      --region)
        region="${2:-}"; shift 2 ;;
      --public-host)
        public_host="${2:-}"; shift 2 ;;
      --with-singbox)
        with_singbox="true"; shift ;;
      --skip-xray)
        skip_xray="true"; shift ;;
      --dry-run)
        dry_run="true"; shift ;;
      --repo)
        REPO="${2:-}"; shift 2 ;;
      --version)
        VERSION="${2:-}"; shift 2 ;;
      --github-proxy)
        GITHUB_PROXY="${2:-}"; shift 2 ;;
      -h|--help)
        usage; exit 0 ;;
      *)
        log_err "Unknown worker option: $1"; usage; exit 1 ;;
    esac
  done

  if [[ -z "$master_url" || -z "$token" ]]; then
    log_err "Both --master and --token are required for worker installation."
    exit 1
  fi

  if [[ -z "$public_host" ]]; then
    log_info "Detecting public IPv4..."
    if ! public_host="$(detect_public_ipv4)"; then
      log_err "Failed to auto-detect public IPv4; please pass --public-host <ip-or-domain> explicitly."
      exit 1
    fi
    log_info "Detected public IPv4: ${public_host}"
  fi

  if [[ -z "$worker_id" ]]; then
    local existing_id=""
    if [[ -r /etc/misub-worker/worker.env ]]; then
      existing_id="$(sed -n 's/^MISUB_WORKER_ID=//p' /etc/misub-worker/worker.env | head -n 1 | tr -d ' \r\n' || true)"
    fi
    if [[ -n "$existing_id" && "$existing_id" != "worker-${host_name}" ]]; then
      worker_id="$existing_id"
    else
      worker_id="$(build_default_worker_id "$worker_name" "$host_name" "$public_host")"
    fi
  fi

  local arch tag
  arch="$(detect_arch)"
  tag="$(resolve_agent_tag)"

  if systemctl is-active --quiet misub-worker.service 2>/dev/null; then
    systemctl stop misub-worker.service
  fi

  download_and_verify "$tag" "misub-worker-linux-${arch}" "/usr/local/bin/misub-worker"

  if [[ "$skip_xray" != "true" && "$dry_run" != "true" ]]; then
    install_xray "$arch"
  fi
  if [[ "$with_singbox" == "true" && "$dry_run" != "true" ]]; then
    install_singbox "$arch"
  fi

  mkdir -p /etc/misub-worker /etc/misub-worker/certs
  cat >/etc/misub-worker/worker.env <<EOF
MISUB_MASTER_URL=${master_url}
MISUB_WORKER_TOKEN=${token}
MISUB_WORKER_ID=${worker_id}
MISUB_WORKER_NAME=${worker_name}
MISUB_WORKER_REGION=${region}
MISUB_PUBLIC_HOST=${public_host}
MISUB_XRAY_CONFIG=/etc/misub-worker/xray-config.json
MISUB_XRAY_BIN=/usr/local/bin/xray
XRAY_LOCATION_ASSET=/usr/local/share/xray
MISUB_SINGBOX_CONFIG=/etc/misub-worker/singbox-config.json
MISUB_SINGBOX_BIN=/usr/local/bin/sing-box
MISUB_CERTS_DIR=/etc/misub-worker/certs
MISUB_GITHUB_PROXY=${GITHUB_PROXY}
MISUB_WORKER_DRY_RUN=${dry_run}
EOF
  chmod 0600 /etc/misub-worker/worker.env

  cat >/etc/systemd/system/misub-worker.service <<'EOF'
[Unit]
Description=MiSub Headless Worker Agent
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/etc/misub-worker
EnvironmentFile=/etc/misub-worker/worker.env
ExecStart=/usr/local/bin/misub-worker
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now misub-worker.service

  log_info "MiSub Worker Agent installed and running!"
  log_info "  Worker ID  : ${worker_id}"
  log_info "  Name       : ${worker_name} (${region})"
  log_info "  PublicHost : ${public_host}"
  log_info "  Logs       : journalctl -u misub-worker -f"
}

cmd_master() {
  require_root
  require_systemd

  local listen_addr="127.0.0.1:18080"
  local admin_token=""
  local worker_token=""
  local data_dir="/var/lib/misub-master"
  local core_bin=""
  local generated_token="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --listen)
        listen_addr="${2:-}"; shift 2 ;;
      --token)
        admin_token="${2:-}"; shift 2 ;;
      --worker-token)
        worker_token="${2:-}"; shift 2 ;;
      --data-dir)
        data_dir="${2:-}"; shift 2 ;;
      --core-bin)
        core_bin="${2:-}"; shift 2 ;;
      --repo)
        REPO="${2:-}"; shift 2 ;;
      --version)
        VERSION="${2:-}"; shift 2 ;;
      --github-proxy)
        GITHUB_PROXY="${2:-}"; shift 2 ;;
      -h|--help)
        usage; exit 0 ;;
      *)
        log_err "Unknown master option: $1"; usage; exit 1 ;;
    esac
  done

  if [[ -z "$admin_token" ]]; then
    admin_token="$(generate_random_token)"
    generated_token="true"
  fi

  local arch tag
  arch="$(detect_arch)"
  tag="$(resolve_agent_tag)"

  if systemctl is-active --quiet misub-master.service 2>/dev/null; then
    systemctl stop misub-master.service
  fi

  download_and_verify "$tag" "misub-master-linux-${arch}" "/usr/local/bin/misub-master"

  mkdir -p /etc/misub-master "$data_dir"
  cat >/etc/misub-master/master.env <<EOF
MISUB_MASTER_LISTEN=${listen_addr}
MISUB_MASTER_TOKEN=${admin_token}
MISUB_WORKER_TOKEN=${worker_token}
MISUB_MASTER_DATA=${data_dir}
MISUB_PROBE_CORE_BIN=${core_bin}
EOF
  chmod 0600 /etc/misub-master/master.env

  cat >/etc/systemd/system/misub-master.service <<'EOF'
[Unit]
Description=MiSub Master Agent Control Plane
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/var/lib/misub-master
EnvironmentFile=/etc/misub-master/master.env
ExecStart=/usr/local/bin/misub-master
Restart=always
RestartSec=3
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now misub-master.service

  log_info "MiSub Master Agent installed and running!"
  log_info "  Listen   : http://${listen_addr}"
  log_info "  DataDir  : ${data_dir}"
  if [[ "$generated_token" == "true" ]]; then
    log_info "  Token    : ${admin_token}  (auto-generated; save this for MiSub Panel & Workers!)"
  else
    log_info "  Token    : (configured via --token)"
  fi
  log_info "  Logs     : journalctl -u misub-master -f"
}

remove_service_unit() {
  local name="$1"
  local bin_path="$2"
  if systemctl list-unit-files "${name}.service" >/dev/null 2>&1; then
    systemctl stop "${name}.service" 2>/dev/null || true
    systemctl disable "${name}.service" 2>/dev/null || true
  fi
  rm -f "/etc/systemd/system/${name}.service" "$bin_path"
}

cmd_uninstall() {
  require_root
  require_systemd

  local target="all"
  local purge="false"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      worker|master|all)
        target="$1"; shift ;;
      --purge)
        purge="true"; shift ;;
      -h|--help)
        usage; exit 0 ;;
      *)
        log_err "Unknown uninstall argument: $1"; usage; exit 1 ;;
    esac
  done

  if [[ "$target" == "worker" || "$target" == "all" ]]; then
    remove_service_unit "misub-worker" "/usr/local/bin/misub-worker"
    if [[ "$purge" == "true" ]]; then
      rm -rf /etc/misub-worker
    fi
    log_info "Removed misub-worker service and binary."
  fi

  if [[ "$target" == "master" || "$target" == "all" ]]; then
    remove_service_unit "misub-master" "/usr/local/bin/misub-master"
    if [[ "$purge" == "true" ]]; then
      rm -rf /etc/misub-master /var/lib/misub-master
    fi
    log_info "Removed misub-master service and binary."
  fi

  systemctl daemon-reload
  log_info "Uninstall complete."
}

main() {
  if [[ $# -eq 0 ]]; then
    usage
    exit 1
  fi
  local sub="$1"
  shift
  case "$sub" in
    worker)
      cmd_worker "$@" ;;
    master)
      cmd_master "$@" ;;
    uninstall)
      cmd_uninstall "$@" ;;
    -h|--help|help)
      usage ;;
    *)
      log_err "Unknown subcommand: $sub"
      usage
      exit 1 ;;
  esac
}

main "$@"
