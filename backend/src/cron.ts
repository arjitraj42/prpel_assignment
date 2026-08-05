import { pgPool, redisClient } from './index';

let timer: NodeJS.Timeout | null = null;

export function startScheduledChecks(intervalMs: number = 60000) {
  console.log(`Starting firmware and timeout scheduled checks (every ${intervalMs / 1000}s)...`);
  
  const runCheck = async () => {
    try {
      await performTimeoutCheck();
    } catch (err) {
      console.error('Error during scheduled timeout check:', err);
    }
    // Schedule next run
    timer = setTimeout(runCheck, intervalMs);
  };

  timer = setTimeout(runCheck, intervalMs);
}

export function stopScheduledChecks() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}

async function performTimeoutCheck() {
  const now = new Date();

  // Query candidates:
  // - fw 1.2.x device, not seen for 20 minutes, currently energized = true
  // - fw >= 1.3 device, not seen for 25 minutes, currently is_device_dead = false
  const query = `
    SELECT 
      ps.pole_id, 
      ps.energized, 
      ps.is_device_dead, 
      ps.fw_version, 
      ps.last_seen,
      ps.last_seq,
      p.feeder_id, 
      p.dt_id
    FROM pole_state ps
    JOIN poles p ON ps.pole_id = p.pole_id
    WHERE 
      (ps.fw_version LIKE '1.2.%' AND ps.last_seen < $1 - INTERVAL '20 minutes' AND ps.energized = true)
      OR
      (ps.fw_version NOT LIKE '1.2.%' AND ps.last_seen < $1 - INTERVAL '25 minutes' AND ps.is_device_dead = false)
  `;

  const res = await pgPool.query(query, [now]);
  
  if (res.rows.length === 0) {
    return;
  }

  console.log(`Scheduled checks: Found ${res.rows.length} devices requiring state updates.`);

  for (const row of res.rows) {
    const isFwOld = row.fw_version && row.fw_version.startsWith('1.2.');
    
    // Check if there is an active scheduled outage for feeder or DT
    const outageRes = await pgPool.query(
      `SELECT id FROM scheduled_outages
       WHERE (
         (scope = 'feeder' AND target_id = $1)
         OR (scope = 'dt' AND target_id = $2)
       )
       AND $3 BETWEEN (start_time - INTERVAL '40 minutes') AND (end_time + INTERVAL '40 minutes')
       LIMIT 1`,
      [row.feeder_id, row.dt_id, now]
    );

    const isOutageActive = outageRes.rows.length > 0;

    let newEnergized = row.energized;
    let newIsDeviceDead = row.is_device_dead;

    if (isFwOld) {
      // fw 1.2.x device timeout: mark energized = false
      newEnergized = false;
    } else {
      // fw >= 1.3 device timeout: mark dead = true and energized = false
      newIsDeviceDead = true;
      newEnergized = false;
    }

    let newSuppressed = false;
    if (!newEnergized && isOutageActive) {
      newSuppressed = true;
    }

    // Perform database update
    await pgPool.query(
      `UPDATE pole_state 
       SET energized = $2, is_device_dead = $3, suppressed_by_schedule = $4
       WHERE pole_id = $1`,
      [row.pole_id, newEnergized, newIsDeviceDead, newSuppressed]
    );

    // Publish state changes if values altered
    const stateChanged = row.energized !== newEnergized || 
                         row.is_device_dead !== newIsDeviceDead ||
                         row.suppressed_by_schedule !== newSuppressed;

    if (stateChanged) {
      const publishPayload = {
        pole_id: row.pole_id,
        energized: newEnergized,
        is_device_dead: newIsDeviceDead,
        last_seen: row.last_seen,
        last_seq: row.last_seq,
        fw_version: row.fw_version,
        suppressed_by_schedule: newSuppressed
      };

      await redisClient.publish('pole:state:changed', JSON.stringify(publishPayload));
    }
  }
}
