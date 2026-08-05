# KSPDB Fault Monitor Decision Log

This document records the engineering decisions, trade-offs, architectural selections, and scope trade-offs made during development.

---

## 1. Nearest-Neighbor Trees for Missing Topologies
- **Alternative**: DT-level fallback (rolling all outages under unmapped DTs to a DT ticket).
- **Selection**: Constructed a **Nearest-Neighbor Spanning Tree** using Euclidean geodetic node distances.
- **Rationale**: While a DT-level rollup avoids false-localization on inferred trees, it loses span-level precision. Nearest-neighbor tree traversal provides specific span localization with honest confidence labelling (`low confidence`). This allows operators to dispatch crews to coordinates while being aware of the estimation uncertainty.

---

## 2. Server-Sent Events (SSE) over WebSockets
- **Alternative**: Full-duplex WebSockets (WS).
- **Selection**: Implemented unidirectional **Server-Sent Events** via `/api/events`.
- **Rationale**: The Operator Console is predominantly read-heavy—receiving live grid logs, ticket states, and restoration events from the server. Operators make edits via standard, RESTful POST endpoints. SSE is simpler to deploy, runs natively over HTTP/1.1 and HTTP/2, requires no special connection upgrade handshakes, and handles reverse-proxy and firewall routing with fewer configurations than WS.

---

## 3. SSE Disconnection Polling Fallback
- **Alternative**: Block UI and await manual operator page refresh.
- **Selection**: Programmed an automatic 10-second REST fallback polling loop when the SSE connection drops.
- **Rationale**: A control room screen cannot go dark at 2 AM. If a network blip drops the EventSource stream, the console switches to active polling, switching back once the stream reconnects.

---

## 4. No Auth System
- **Selection**: Bypassed authentication, leaving security to sub-district network stubs.
- **Rationale**: Per project specifications, the control panel must work without login to prevent session timeouts during critical operations.

---

## 5. Scope Cuts & Future Roadmaps (2-Week Projection)

Had we spent two more weeks on this repository, we would prioritize the following:

1. **Geodetic Clustering for Inferred Lines**: Upgrade nearest-neighbor calculation to group poles using road geometries (GPS street paths) rather than straight Euclidean lines, resolving parallel-line crossing errors.
2. **Persistent Ticket Archive**: Implement ticket table historical partitions so resolved/closed tickets over 30 days old are moved out of active memory indexes.
3. **Crew Dispatch & Status Maps**: Integrate crew location telemetry on the Leaflet map using pulsing blue markers to show proximity to active faults.
4. **WebSocket/SSE Load Balancing**: Install Redis-backed SSE adapters to synchronize events across multiple scaled instances of the backend node process.
