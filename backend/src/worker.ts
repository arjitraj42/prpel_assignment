import { pgPool, redisClient } from './index';
import { recordProcessingTime, recordFirstDarkTime } from './perf';
import { performance } from 'perf_hooks';

export interface TelemetryMessage {
  device_id: string;
  pole_id: string;
  event: 'heartbeat' | 'power_lost' | 'power_restored' | 'boot';
  energized: boolean;
  ts: string; // ISO string from device
  seq: number;
  battery_mv: number;
  rssi: number;
  fw: string;
  received_at: string; // Server time ISO string
}

// Background loop flag
let isRunning = true;

export function stopTelemetryWorker() {
  isRunning = false;
}

export async function startTelemetryWorker() {
  console.log('Starting Telemetry Worker...');
  
  while (isRunning) {
    try {
      // Pop from the telemetry queue
      const result = await redisClient.blPop('telemetry:queue', 5);
      
      if (result && result.element) {
        const message: TelemetryMessage = JSON.parse(result.element);
        await processTelemetryMessage(message);
      }
    } catch (error) {
      console.error('Error in telemetry worker loop:', error);
      // Wait to avoid tight loop on persistent failures
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
}

async function processTelemetryMessage(msg: TelemetryMessage) {
  const startTime = performance.now();
  const receivedAtDate = new Date(msg.received_at);

  // 1. Deduplication using Redis key dedup:{pole_id}:{seq}
  const dedupKey = `dedup:${msg.pole_id}:${msg.seq}`;
  
  // Set key with TTL of 8 hours, NX: true means set only if it doesn't exist
  const setRes = await redisClient.set(dedupKey, '1', {
    EX: 8 * 60 * 60,
    NX: true
  });
  
  const isDuplicate = setRes === null; // If NX check failed, it's a duplicate

  // 2. Store in telemetry_events (always store, even if duplicate)
  let eventId: number | null = null;
  try {
    const insertRes = await pgPool.query(
      `INSERT INTO telemetry_events 
       (pole_id, device_id, event, energized, ts, seq, battery_mv, rssi, fw_version, received_at, is_duplicate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id`,
      [
        msg.pole_id,
        msg.device_id,
        msg.event,
        msg.energized,
        new Date(msg.ts),
        msg.seq,
        msg.battery_mv,
        msg.rssi,
        msg.fw,
        receivedAtDate,
        isDuplicate
      ]
    );
    eventId = insertRes.rows[0].id;
  } catch (err) {
    console.error(`Failed to store telemetry event for pole ${msg.pole_id}:`, err);
    return; // Stop if db store fails (prevents inconsistent state)
  }

  // 3. Out-of-order check: fetch current state
  const stateRes = await pgPool.query(
    'SELECT last_seq, energized, is_device_dead, suppressed_by_schedule FROM pole_state WHERE pole_id = $1',
    [msg.pole_id]
  );
  
  const hasExistingState = stateRes.rows.length > 0;
  const currentState = stateRes.rows[0];

  if (hasExistingState && msg.seq < currentState.last_seq) {
    // Incoming seq is lower than last processed seq. Skip update to pole_state.
    return;
  }

  // 4. Fetch pole feeder & DT details to check active scheduled outages
  const poleDetailsRes = await pgPool.query(
    'SELECT feeder_id, dt_id FROM poles WHERE pole_id = $1',
    [msg.pole_id]
  );

  if (poleDetailsRes.rows.length === 0) {
    console.warn(`Telemetry received for unregistered pole_id: ${msg.pole_id}`);
    return;
  }

  const { feeder_id, dt_id } = poleDetailsRes.rows[0];

  // Check if there is an active scheduled outage for this feeder or DT
  // Using ±40 minute buffer around current received_at time
  const outageRes = await pgPool.query(
    `SELECT id FROM scheduled_outages
     WHERE (
       (scope = 'feeder' AND target_id = $1)
       OR (scope = 'dt' AND target_id = $2)
     )
     AND $3 BETWEEN (start_time - INTERVAL '40 minutes') AND (end_time + INTERVAL '40 minutes')
     LIMIT 1`,
    [feeder_id, dt_id, receivedAtDate]
  );
  
  const isOutageActive = outageRes.rows.length > 0;

  // 5. Determine new state values
  // Mark energized = false if:
  // - event is power_lost, OR
  // - event is heartbeat/power_restored/boot and energized field is false
  let newEnergized = true;
  if (msg.event === 'power_lost' || msg.energized === false) {
    newEnergized = false;
  }

  // Mark is_device_dead = true if:
  // - battery_mv < 3200
  // - rssi < -105 consistently (3 consecutive events)
  let newIsDeviceDead = hasExistingState ? currentState.is_device_dead : false;
  
  if (msg.battery_mv !== null && msg.battery_mv < 3200) {
    newIsDeviceDead = true;
  }

  if (msg.rssi !== null && msg.rssi < -105) {
    // Check if the last two events before the current one also have rssi < -105
    const recentRssiRes = await pgPool.query(
      `SELECT rssi FROM telemetry_events 
       WHERE pole_id = $1 AND id != $2 
       ORDER BY ts DESC LIMIT 2`,
      [msg.pole_id, eventId]
    );
    if (
      recentRssiRes.rows.length === 2 && 
      recentRssiRes.rows.every(r => r.rssi !== null && r.rssi < -105)
    ) {
      newIsDeviceDead = true;
    }
  }

  // Active outage suppression logic:
  // If pole is being marked dark (energized = false), and there is an active scheduled outage,
  // we set suppressed_by_schedule = true. Otherwise false.
  let suppressedBySchedule = false;
  if (!newEnergized && isOutageActive) {
    suppressedBySchedule = true;
  }

  // Register first dark pole detection if grid is currently healthy
  if (!newEnergized && (!hasExistingState || currentState.energized) && !isOutageActive && !newIsDeviceDead) {
    recordFirstDarkTime(dt_id);
  }

  // 6. Upsert the state in pole_state
  await pgPool.query(
    `INSERT INTO pole_state (pole_id, energized, last_seen, last_seq, fw_version, is_device_dead, suppressed_by_schedule)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (pole_id) DO UPDATE SET
       energized = EXCLUDED.energized,
       last_seen = EXCLUDED.last_seen,
       last_seq = EXCLUDED.last_seq,
       fw_version = EXCLUDED.fw_version,
       is_device_dead = EXCLUDED.is_device_dead,
       suppressed_by_schedule = EXCLUDED.suppressed_by_schedule`,
    [
      msg.pole_id,
      newEnergized,
      receivedAtDate,
      msg.seq,
      msg.fw,
      newIsDeviceDead,
      suppressedBySchedule
    ]
  );

  // 7. Check if state changed and publish via Redis Pub/Sub
  const stateChanged = !hasExistingState || 
    currentState.energized !== newEnergized || 
    currentState.is_device_dead !== newIsDeviceDead ||
    currentState.suppressed_by_schedule !== suppressedBySchedule;

  if (stateChanged) {
    const publishPayload = {
      pole_id: msg.pole_id,
      energized: newEnergized,
      is_device_dead: newIsDeviceDead,
      last_seen: msg.received_at,
      last_seq: msg.seq,
      fw_version: msg.fw,
      suppressed_by_schedule: suppressedBySchedule
    };

    await redisClient.publish('pole:state:changed', JSON.stringify(publishPayload));
  }

  recordProcessingTime(performance.now() - startTime);
}
