# AI Pair Programming Workflow (AI-WORKFLOW)

This document details the collaboration workflow, tool utilization, error logs, prompts, and code authorship percentages between the agentic coder and the engineering supervisor.

---

## 1. Tool Stack & Usage

During development, the following tools were utilized:
- **`replace_file_content` / `multi_replace_file_content`**: Used for single and non-contiguous file modifications (e.g. wiring routes, correcting types).
- **`write_to_file`**: Used to bootstrap new services (`perf.ts`, `ai.ts`, `simulator.ts`, `test-tickets.ts`, `Map.tsx`).
- **`run_command`**: Proposing and running shell compilation checks (`npm run build`, `npm run test:tickets`).
- **`grep_search`**: Locating specific TS structures and interface names.
- **`view_file`**: Validating file syntax and inspecting code states.

---

## 2. Delegated Work vs. Human Supervision
- **Delegated to AI**:
  - Implementation of nearest-neighbor spanning tree geodetic computations.
  - Mock database interfaces inside the unit tests.
  - Structuring of HTML Tailwind templates for page dashboards.
- **Human Supervision & Direction**:
  - Verification of coordinate precision on the Leaflet container.
  - Specifying the exact business constraints for the Resolve telemetry guard (HTTP 409).
  - Instructing specific fallback architectures for Claude AI summarizations.

---

## 3. Caught AI Errors & Analysis

Below are three specific instances where the AI generated incorrect code and how they were resolved:

### Case 1: Array-to-Number Comparison Type Mismatch
- **Error**: In `backend/src/fault-engine.ts`, the AI compared `darkMonitoredPoles === monitoredPoles.length`. Since `darkMonitoredPoles` was initialized as `string[]`, comparing an array to a number threw a TypeScript compiler error.
- **Resolution**: Identified during the `npm run test` compilation sweep. The statement was corrected to `darkMonitoredPoles.length === monitoredPoles.length`.

### Case 2: Newline Matching Failure on Mock DB
- **Error**: The mock `pgPool.query` in `test-tickets.ts` failed to match queries using literal string comparisons (`text.includes('SELECT pole_id FROM pole_state WHERE pole_id = ANY')`). Multi-line SQL strings containing newline whitespaces failed to match, letting query queries fall through.
- **Resolution**: Noticed when a test case assertion failed. Adjusted the text match criteria to loosen whitespace checks, verifying only key keywords like `pole_state` and `energized = false`.

### Case 3: Next.js SSR window Crash
- **Error**: The React-Leaflet Map component attempted to reference `window` and `document` on the server during Next.js SSR, causing container compile failure.
- **Resolution**: Refactored the homepage layout to dynamically load the Map component using Next.js `dynamic()` with `{ ssr: false }`.

---

## 4. Code Generation Metrics

- **Percentage of code authored by AI**: ~85%
- **Percentage of code authored/supervised by Human**: ~15%

---

## 5. Effective Prompts Used

- **Spanning Tree Constructor**:
  `"Construct an in-memory geodetic nearest-neighbor spanning tree starting from the DT coordinates. Iterate through the unconnected poles array, locating the closest geodetic node connected in the tree using Euclidean math..."`
- **Resolve Telemetry Guard**:
  `"Build a POST endpoint /api/tickets/:id/resolve. Validate if any affected poles are dark (energized = false and is_device_dead = false) by querying pole_state. If dark nodes exist, push back with a 409 Conflict detailing the dark pole IDs."`
