# KSPDB Fault Monitor

KSPDB Fault Monitor is a real-time fault detection and ticket lifecycle tracking system built for the Karnataka State Power Distribution Board subgrid. The platform processes high-frequency telemetry heartbeats and power state reports from utility pole sensors to localize, prioritize, and auto-verify electrical grid outages (Feeder, Transformer/DT, and Span line wire breaks).

The system features a geodetic map dashboard designed specifically for control room operators to inspect live outages, coordinate crew assignments, and track auto-restoration telemetry updates in real-time. It includes a robust fault simulator panel allowing operators and developers to inject grid faults, noise, clock skew, and scheduled outages to validate grid resilience.

---

## Quickstart

Start the entire subgrid telemetry ingestion and monitoring platform in a single command using Docker Compose:

```bash
git clone https://github.com/KSPDB/propel.git
cd propel
docker compose up --build
```

- **Operator Console UI**: `http://localhost:3000`
- **Fault Simulator Panel**: `http://localhost:3000/simulator`
- **Express API Gateway**: `http://localhost:4000`
- **API Health Check**: `http://localhost:4000/health`
- **Performance Diagnostics**: `http://localhost:4000/api/health/perf`

*Note: Bengaluru coordinates (12.9716°N, 77.5946°E) seeding starts automatically on first boot, populating 4 substations, 31 feeders, 412 DTs, and ~5,000 poles (~91% device coverage).*

---

## Technical Documentation Guides

The repository contains five dedicated documents detailing the architecture, configuration, decisions, and workflow:

1. [README.md](file:///c:/Users/Arjit/Desktop/propel/README.md) - This document (intro, quickstart, URLs).
2. [ARCHITECTURE.md](file:///c:/Users/Arjit/Desktop/propel/ARCHITECTURE.md) - Subgrid pipeline data flows, Graph Spanning Tree traversal algorithms, noise handling parameters, Claude AI ticket summaries, and benchmark targets.
3. [DEPLOYMENT.md](file:///c:/Users/Arjit/Desktop/propel/DEPLOYMENT.md) - Environmental variables, local manual setups, port bindings, reverse proxy configurations, and clean state resets.
4. [DECISIONS.md](file:///c:/Users/Arjit/Desktop/propel/DECISIONS.md) - Rationale behind Geodetic Spanning Trees, Server-Sent Events selection, auth stubs, and future work.
5. [AI-WORKFLOW.md](file:///c:/Users/Arjit/Desktop/propel/AI-WORKFLOW.md) - Pair programming logs, LLM error analyses, prompts used, and agent contribution breakdowns.
