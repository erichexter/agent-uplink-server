#!/bin/sh
# S1 acceptance (spec 2.2, 8.1 install/init, review B1/B2): run the real install.sh as uid 4242 from an
# empty folder, then prove every file it made is owned by 4242 with the spec modes, that a second init
# keeps every file, that `up` before `init` fails on the missing .env, and that the container runs as
# 4242 with a healthcheck that reads UPLINK_PORT.
#
#   test/install/init-as-uid.sh <image> <run-tag>
#
# <image> must be tagged ghcr.io/erichexter/agent-uplink-server:<UPLINK_VERSION baked into it> so that
# compose finds it locally (pull_policy: missing). Shared-runner rules (dev-practices 6): every name
# carries <run-tag>, no fixed host port (UPLINK_HOST_PORT=0), no process kills, all files under
# .ci/<run-tag> in the work tree, and the cleanup removes only what this script made.
set -eu

IMAGE=$1
TAG=$2
TEST_UID=4242
# Pinned by digest (docker:29-cli).
CLI_IMAGE=docker:29-cli@sha256:eade43d42d61395f3378ab33afb671f8f31cdc1429a525341911346348173c35
SOCK=/var/run/docker.sock
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK="$ROOT/.ci/$TAG"
PROJECT="uplink-ci-$TAG"
SOCK_GID=$(stat -c %g "$SOCK")

# A unique name for each helper container. A counter would not work: $(...) runs in a subshell.
cname() { printf 'uplink-ci-%s-%s-%s' "$TAG" "$1" "$(od -An -N4 -tu4 /dev/urandom | tr -d ' ')"; }

say() { printf '%s\n' "init-as-uid: $*"; }
fail() { printf '%s\n' "init-as-uid: FAIL: $*" >&2; exit 1; }

# A root helper, used only to read 0700 folders and to delete what uid 4242 made.
asroot() {
  docker run --rm --name "$(cname helper)" -u 0 -v "$WORK:$WORK" --entrypoint sh "$IMAGE" -c "$1"
}

# Run a command as uid 4242 with the docker CLI, in a folder that has the same path on the host
# (install.sh passes "$PWD" to docker, and the daemon reads that path on the host).
as_uid() {
  dir=$1
  shift
  docker run --rm --name "$(cname cli)" -u "$TEST_UID:$TEST_UID" --group-add "$SOCK_GID" \
    -v "$SOCK:$SOCK" -v "$WORK:$WORK" -w "$dir" \
    -e HOME=/tmp -e DOCKER_CONFIG=/tmp/.docker -e UPLINK_IMAGE="$IMAGE" -e COMPOSE_PROJECT_NAME="$PROJECT" -e T \
    "$CLI_IMAGE" "$@"
}

diagnostics() {
  echo "---- diagnostics (dev-practices 6) ----"
  as_uid "$WORK/install" docker compose ps -a || true
  cid=$(as_uid "$WORK/install" docker compose ps -aq uplink 2>/dev/null || true)
  if [ -n "$cid" ]; then
    docker inspect -f 'state={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" || true
    docker logs --tail 50 "$cid" 2>&1 || true
  fi
  uptime || true
  free -m 2>/dev/null || true
}

cleanup() {
  rc=$?
  if [ "$rc" -ne 0 ] && [ -d "$WORK/install" ]; then diagnostics; fi
  if [ -d "$WORK/install" ]; then
    as_uid "$WORK/install" docker compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  fi
  if [ -d "$WORK" ]; then
    asroot "find '$WORK' -mindepth 1 -delete" >/dev/null 2>&1 || true
    rmdir "$WORK" 2>/dev/null || true
  fi
  exit "$rc"
}
trap cleanup EXIT INT TERM

[ ! -e "$WORK" ] || fail "$WORK exists already"
mkdir -p "$WORK/install" "$WORK/noinit"
for d in install noinit; do
  cp "$ROOT/install.sh" "$ROOT/compose.yaml" "$WORK/$d/"
  # A test container must never come back by itself after a cancelled run (review Major 2).
  printf 'services:\n  uplink:\n    restart: "no"\n' > "$WORK/$d/compose.override.yaml"
done
# The folders belong to uid 4242, as they would for a real user. They hold only install.sh and compose.yaml.
asroot "chown $TEST_UID:$TEST_UID '$WORK/install' '$WORK/noinit'"

say "1. up before init must fail on the missing .env"
if out=$(as_uid "$WORK/noinit" sh ./install.sh up 2>&1); then
  fail "up before init exited 0: $out"
fi
printf '%s\n' "$out" | grep -q '\.env' || fail "up before init did not name .env: $out"
say "   ok: $(printf '%s\n' "$out" | grep '\.env' | head -n 1)"

say "2. init as uid $TEST_UID from an empty folder"
out=$(as_uid "$WORK/install" sh ./install.sh init --public-url https://uplink.example.com --agent-remote no) \
  || fail "init failed: $out"
printf '%s\n' "$out"

say "3. owner and mode of each file init made"
listing=$(asroot "cd '$WORK/install' && stat -c '%u:%g %a %n' .env config config/uplink.yaml secrets data")
printf '%s\n' "$listing"
expect() {
  printf '%s\n' "$listing" | grep -qx "$TEST_UID:$TEST_UID $1 $2" || fail "$2 is not $TEST_UID:$TEST_UID mode $1"
}
expect 600 .env
expect 700 config
expect 600 config/uplink.yaml
expect 700 secrets
expect 700 data
others=$(asroot "find '$WORK/install' -mindepth 1 ! -name install.sh ! -name compose.yaml ! -name compose.override.yaml ! -uid $TEST_UID")
[ -z "$others" ] || fail "files not owned by $TEST_UID: $others"
made=$(asroot "find '$WORK/install' -mindepth 1 -uid $TEST_UID | wc -l")
[ "$made" -ge 5 ] || fail "expected at least 5 entries owned by $TEST_UID, found $made"
asroot "grep -qx \"UPLINK_UID='$TEST_UID'\" '$WORK/install/.env' && grep -qx \"UPLINK_GID='$TEST_UID'\" '$WORK/install/.env'" \
  || fail ".env does not hold UPLINK_UID/GID=$TEST_UID"
say "   ok: $made entries, all owned by $TEST_UID; .env has UPLINK_UID=$TEST_UID"

say "4. a second init keeps every file"
before=$(asroot "cd '$WORK/install' && sha256sum .env config/uplink.yaml")
out=$(as_uid "$WORK/install" sh ./install.sh init --public-url https://other.example.com --agent-remote yes) \
  || fail "second init failed: $out"
for p in .env config/ config/uplink.yaml secrets/ data/; do
  printf '%s\n' "$out" | grep -qx "kept $p" || fail "second init did not print 'kept $p': $out"
done
after=$(asroot "cd '$WORK/install' && sha256sum .env config/uplink.yaml")
[ "$before" = "$after" ] || fail "second init changed a file"
say "   ok: kept 5 of 5"

say "5. up as uid $TEST_UID, port from UPLINK_PORT, no fixed host port"
# Root appends, so the file keeps its owner and mode.
asroot "printf 'UPLINK_PORT=8795\nUPLINK_HOST_PORT=0\n' >> '$WORK/install/.env'"
out=$(as_uid "$WORK/install" sh ./install.sh up 2>&1) || fail "up failed: $out"
printf '%s\n' "$out" | tail -n 3
restart=$(as_uid "$WORK/install" sh -c 'docker inspect -f "{{.HostConfig.RestartPolicy.Name}}" "$(docker compose ps -q uplink)"')
[ "$restart" = "no" ] || fail "restart policy is $restart; the override did not apply"
cuser=$(as_uid "$WORK/install" sh -c 'docker inspect -f "{{.Config.User}}" "$(docker compose ps -q uplink)"')
[ "$cuser" = "$TEST_UID:$TEST_UID" ] || fail "container user is $cuser"
health=$(as_uid "$WORK/install" docker compose exec -T uplink node -e \
  "fetch('http://127.0.0.1:8795/health').then(r=>r.text()).then(t=>console.log(t))")
printf '%s\n' "$health" | grep -q '"status":"ok"' || fail "/health on 8795: $health"
say "   ok: container user $cuser, healthy, /health $health"

say "6. files the server wrote are owned by $TEST_UID, mode 0600"
dbinfo=$(asroot "stat -c '%u:%g %a %n' '$WORK/install/data/uplink.db'")
printf '%s\n' "$dbinfo"
printf '%s\n' "$dbinfo" | grep -q "^$TEST_UID:$TEST_UID 600 " || fail "uplink.db: $dbinfo"
others=$(asroot "find '$WORK/install/data' ! -uid $TEST_UID")
[ -z "$others" ] || fail "data files not owned by $TEST_UID: $others"

say "7. the CLI in the container: agent add, then /health detail with that token"
token=$(as_uid "$WORK/install" docker compose exec -T uplink uplink agent add ci-agent | sed -n 's/^token: //p')
case "$token" in upa_*) ;; *) fail "agent add printed no token" ;; esac
# The token travels in the environment (-e T), never on a command line.
T=$token
export T
detail=$(as_uid "$WORK/install" docker compose exec -T -e T uplink node -e \
  "fetch('http://127.0.0.1:8795/health',{headers:{Authorization:'Bearer '+process.env.T}}).then(r=>r.json()).then(j=>console.log(Object.keys(j).sort().join(',')))")
unset T
[ "$detail" = "agents,db_ok,devices_active,last_location_age_s,notifiers,push_mode,status,uptime_s,version" ] \
  || fail "detail keys: $detail"
say "   ok: detail keys $detail"

say "PASS"
