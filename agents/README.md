# MiSub Agents (MVP)

Lightweight, zero-dependency Go binaries implementing the **MiSub Panel → Master Agent → Headless Worker Agent** 3-tier architecture (no Docker required).

## Components

1. **`master-agent` (`cmd/master-agent`)**:
   - Runs on your local machine (via Cloudflare Tunnel or localhost) or a master VPS.
   - Exposes REST API (`/api/v1/*`) for MiSub Panel: worker inventory, inbound creation (VLESS-REALITY / Trojan / VMess), Xray config generation (including outbounds & routing), and real TCP/HTTP latency probing.
   - Receives outbound heartbeats from headless worker agents.

2. **`worker-agent` (`cmd/worker-agent`)**:
   - Ultra-lightweight headless binary for proxy VPS / NAT instances (no Web UI, no DB, no Docker).
   - Connects **outbound** to Master Agent, pulls updated Xray `config.json` on version change, writes atomically, and supervises `xray-core`.

## Local Quick Start

```bash
cd agents

# 1. Start Master Agent
go run ./cmd/master-agent --listen 127.0.0.1:18080 --token dev-master-token

# 2. Start a Worker Agent (use --dry-run if xray-core is not installed locally)
go run ./cmd/worker-agent \
  --master http://127.0.0.1:18080 \
  --token dev-master-token \
  --id jp-01 \
  --name JP-Tokyo-01 \
  --region JP \
  --public-host jp.example.com \
  --dry-run
```

## Cross-Compile for Linux VPS (No Docker)

```bash
GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o dist/misub-master-agent ./cmd/master-agent
GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o dist/misub-worker-agent ./cmd/worker-agent
```
