# KSPDB Fault Monitor Deployment Guide

This document details the configuration, run commands, troubleshooting, and reset steps for the KSPDB Fault Monitor.

---

## 1. Prerequisites

Before deploying the stack, ensure the following applications are installed:

- **Docker Desktop**: Version 20.10+ (includes Docker Compose)
- **Node.js**: Version 18.x or 20.x (if running/testing services locally)
- **NPM**: Version 9.x+

---

## 2. Ports Allocation

Ensure the following ports on your host machine are unoccupied before booting:

| Service | Port | Description |
|---|---|---|
| `frontend` | `3000` | Next.js Operator Dashboard UI |
| `backend` | `4000` | Express REST API & SSE Events Stream |
| `postgres` | `5432` | PostgreSQL Database Server |
| `redis` | `6379` | Redis Queue and Pub/Sub Cache |

---

## 3. Deployment Commands

Follow these steps to boot the subgrid stack:

```bash
# 1. Clone the project repository
git clone https://github.com/KSPDB/propel.git
cd propel

# 2. Start the Docker containers (Builds images from scratch and seeds data)
docker compose up --build -d

# 3. Stream backend logs to confirm startup migration and seeding
docker compose logs -f backend
```

---

## 4. Environment Variables

Environmental keys are defined in the root `.env` file (copied to Docker containers on boot):

| Name | Default Value | Purpose |
|---|---|---|
| `PORT` | `4000` | Port for the backend Express server |
| `DATABASE_URL` | `postgresql://postgres:postgres_password@postgres:5432/kspdb` | Database connection string |
| `REDIS_URL` | `redis://redis:6379` | Redis cache and queue address |
| `NEXT_PUBLIC_API_URL` | `http://localhost:4000` | Public backend target URL for SSE/REST in browser |
| `ANTHROPIC_API_KEY` | `your_key_here` | Optional API key for Claude Summaries |

---

## 5. Troubleshooting Guide

### A. Port Conflicts
If you encounter `port already in use` errors during start:
- Identify and stop the local PostgreSQL or Redis services running on your machine:
  - **Windows Powershell**:
    `Stop-Service -Name postgresql*` (stops local PG)
  - **Linux/macOS**:
    `sudo service postgresql stop`
    `sudo service redis-server stop`

### B. CORS & SSE through Proxy (Nginx / Cloudflare)
When routing Server-Sent Events (SSE) through a reverse proxy:
- Nginx will buffer events, causing delays. Add `proxy_buffering off;` and `X-Accel-Buffering: no` headers.
- Next.js config contains a proxy bypass if CORS checks trigger: ensure `NEXT_PUBLIC_API_URL` matches the external address accessed by the browser.

### C. ARM vs x86 Architectures
If running on Apple Silicon (M1/M2/M3) or ARM64 Linux:
- The `postgres:15-alpine` and `redis:7-alpine` Docker images natively support multi-arch builds and run optimally. No changes needed.

### D. Cold Start Seeding Race
On first startup, the database container might take 2-4 seconds to spin up:
- The backend has a `depends_on: postgres: condition: service_healthy` check. This forces the backend build and migrations to wait until PostgreSQL is fully initialized and reporting healthy before starting.

---

## 6. How to Reset to Clean State

To completely wipe the database, clear Redis caches, and run synthetic grid seeding from scratch:

```bash
# 1. Stop and remove docker volumes
docker compose down -v

# 2. Build and start again from clean slate
docker compose up --build -d
```
