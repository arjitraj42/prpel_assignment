import { redisClient } from './index';

// Performance state metrics (in-memory sliding windows)
const processingTimes: number[] = [];
const faultLatencies: number[] = []; // Last 10 fault detection latencies (ms)
const dtFirstDarkTimes = new Map<string, number>(); // dt_id -> first dark timestamp (ms)

/**
 * Records processing time for a single telemetry message in the worker.
 */
export function recordProcessingTime(ms: number) {
  processingTimes.push(ms);
  if (processingTimes.length > 1000) {
    processingTimes.shift();
  }
}

/**
 * Records the timestamp when a DT's first pole reports dark.
 */
export function recordFirstDarkTime(dtId: string) {
  if (!dtFirstDarkTimes.has(dtId)) {
    dtFirstDarkTimes.set(dtId, Date.now());
    console.log(`[PERF] Registered first dark pole for DT ${dtId}.`);
  }
}

/**
 * Calculates latency when a fault ticket is created for a DT,
 * and records the duration in the latencies window.
 */
export function recordFaultTicketCreated(dtId: string) {
  const startTime = dtFirstDarkTimes.get(dtId);
  if (startTime) {
    const latency = Date.now() - startTime;
    faultLatencies.push(latency);
    if (faultLatencies.length > 10) {
      faultLatencies.shift();
    }
    dtFirstDarkTimes.delete(dtId);
    console.log(`[PERF] Ticket created for DT ${dtId}. Localization latency: ${(latency / 1000).toFixed(2)} seconds.`);
  }
}

/**
 * Fetches and formats active metrics reports.
 */
export async function getPerfMetrics() {
  let queueDepth = 0;
  try {
    queueDepth = await redisClient.lLen('telemetry:queue');
  } catch (err) {
    console.error('Failed to get Redis queue length:', err);
  }

  // Calculate average processing time
  const avgProcessingTime = processingTimes.length > 0
    ? processingTimes.reduce((sum, t) => sum + t, 0) / processingTimes.length
    : 0;

  // Calculate p95 latency
  let p95Latency = 0;
  let targetMet = true;

  if (faultLatencies.length > 0) {
    const sorted = [...faultLatencies].sort((a, b) => a - b);
    const index = Math.floor(sorted.length * 0.95);
    p95Latency = sorted[index];
    targetMet = p95Latency < 120000; // 120 seconds target
  }

  return {
    queue_depth: queueDepth,
    average_processing_time_ms: Math.round(avgProcessingTime * 100) / 100,
    fault_detection_latencies_ms: faultLatencies,
    p95_latency_ms: p95Latency,
    p95_target_met: targetMet
  };
}
