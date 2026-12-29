# Sourced by .github/workflows/autostart.yml.
# wait_health PORT SECONDS — until http://127.0.0.1:PORT/health answers 2xx.
wait_health() {
  local port=$1 secs=$2 i
  for i in $(seq 1 "$secs"); do
    curl -fsS -m 3 "http://127.0.0.1:$port/health" >/dev/null 2>&1 && { echo "port $port: /health ok after ${i}s"; return 0; }
    sleep 1
  done
  echo "::error::port $port: /health did not answer within ${secs}s"
  return 1
}
# wait_down PORT SECONDS — until nothing answers on PORT.
wait_down() {
  local port=$1 secs=$2 i
  for i in $(seq 1 "$secs"); do
    curl -fsS -m 2 "http://127.0.0.1:$port/health" >/dev/null 2>&1 || { echo "port $port: down after ${i}s"; return 0; }
    sleep 1
  done
  echo "::error::port $port still answers after ${secs}s"
  return 1
}
