#!/bin/sh
# Uplink Server installer (spec 2.2). POSIX sh. Needs docker (Compose v2) and id.
#   ./install.sh          init, up, doctor, then pair (spec 2.2)
#   ./install.sh init [--public-url <https url>] [--agent-remote yes|no] [--push direct|relay|none]
#   ./install.sh up
#   ./install.sh doctor   checks in the container, then from this host through the public URL
#   ./install.sh pair --name <text> [--tid <t>] [--show-token]
#   ./install.sh restore <file>   stop, restore a backup (a path inside the container, /data/backups/...), start
set -eu

UPLINK_RELEASE_VERSION=0.1.0
# UPLINK_IMAGE lets a test run a locally built image. Normal installs leave it unset.
IMAGE=${UPLINK_IMAGE:-ghcr.io/erichexter/agent-uplink-server:$UPLINK_RELEASE_VERSION}

cd "$(dirname "$0")"

# Never as root (review Major 1): the container runs as the uid that runs this script.
[ "$(id -u)" -ne 0 ] || {
  echo "install.sh: do not run as root. Add your user to the docker group (sudo usermod -aG docker \$USER), log in again, then run ./install.sh" >&2
  exit 1
}

need() {
  command -v "$1" >/dev/null 2>&1 || { echo "install.sh: $1 is required" >&2; exit 1; }
}

cmd_init() {
  need docker
  need id
  # init runs as a one-shot container (not the compose service), as the host user, so every file
  # it writes belongs to that user (review B1, B2).
  if [ -t 0 ] && [ -t 1 ]; then
    docker run --rm -it -u "$(id -u):$(id -g)" -v "$PWD:/work" "$IMAGE" init --dir /work "$@"
  else
    docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:/work" "$IMAGE" init --dir /work "$@"
  fi
}

cmd_up() {
  need docker
  docker compose up -d
  i=0
  while [ "$i" -lt 60 ]; do
    cid=$(docker compose ps -q uplink)
    if [ -n "$cid" ]; then
      state=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid")
      if [ "$state" = "healthy" ]; then
        echo "uplink is healthy"
        return 0
      fi
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "install.sh: uplink is not healthy after 60 s" >&2
  docker compose ps >&2 || true
  docker compose logs --tail 50 uplink >&2 || true
  return 1
}

# A value from .env (init writes them single-quoted).
env_value() {
  sed -n "s/^$1='\{0,1\}\([^']*\)'\{0,1\}\$/\1/p" .env | tail -n 1
}

cmd_doctor() {
  need docker
  need curl
  status=0
  docker compose exec -T uplink uplink doctor || status=1
  url=$(env_value UPLINK_PUBLIC_URL)
  # From the host: a Linux container does not resolve MagicDNS names (spec 2.6), so this check runs here.
  if body=$(curl -fsS -m 10 "$url/health" 2>&1) && printf '%s' "$body" | grep -q '"status":"ok"'; then
    echo "OK   public: $url/health answers (the TLS certificate verifies)"
  else
    echo "FAIL public: $url/health does not answer over verified HTTPS -> check the HTTPS proxy and its certificate (INSTALL.md, section 3)"
    status=1
  fi
  # Spec 3.2 limit: through the public URL the server must see a proxy. With local-only on, an agent route then
  # answers 403 before it reads a token. A 401 means requests through the public URL look direct.
  if [ "$(env_value UPLINK_AGENT_ROUTES_LOCAL_ONLY)" != "false" ]; then
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 10 "$url/api/v1/status" || true)
    case "$code" in
      403) echo "OK   proxy: requests through the public URL are seen as proxied (local-only holds)" ;;
      401) echo "FAIL proxy: requests through the public URL look direct -> use an HTTPS proxy that adds a forwarding header (INSTALL.md, section 3)"; status=1 ;;
      *) echo "WARN proxy: $url/api/v1/status answered $code; expected 403" ;;
    esac
  fi
  return $status
}

cmd_pair() {
  # pair runs in the container. A PNG there lands in the container's own tmpfs, which this host cannot see, and the
  # server cannot delete a file on this host. So --png is refused here by design: the QR code in
  # the terminal is the only install path.
  for a in "$@"; do
    case "$a" in
      --png|--png=*) echo "install.sh pair: --png is not available through install.sh: pair runs in the container, and the server can only delete a PNG inside it. Scan the QR code in this terminal." >&2; exit 2 ;;
    esac
  done
  need docker
  if [ -t 0 ] && [ -t 1 ]; then
    docker compose exec uplink uplink pair "$@"
  else
    docker compose exec -T uplink uplink pair "$@"
  fi
}

case "${1:-}" in
  "")
    cmd_init
    cmd_up
    cmd_doctor
    cmd_pair --name "My iPhone"
    ;;
  init)
    shift
    cmd_init "$@"
    ;;
  up)
    cmd_up
    ;;
  restore)
    [ $# -eq 2 ] || { echo "usage: ./install.sh restore /data/backups/uplink-<date>.db" >&2; exit 2; }
    need docker
    docker compose stop uplink
    docker compose run --rm uplink restore "$2"
    docker compose up -d
    ;;
  doctor)
    cmd_doctor
    ;;
  pair)
    shift
    cmd_pair "$@"
    ;;
  *)
    echo "usage: ./install.sh [init [--public-url <url>] [--agent-remote yes|no] [--push direct|relay|none] | up | doctor | pair --name <text> | restore <file>]" >&2
    exit 2
    ;;
esac
