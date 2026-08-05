import { pgPool, redisClient } from './index';
import { topologyResolver } from './topology';
import { triggerFaultLocalization } from './fault-engine';
import crypto from 'crypto';

interface SimulatorLog {
  timestamp: string;
  pole_id: string;
  event: string;
  details: string;
}

// Global in-memory log of simulated events for the dashboard
export let simulatorLogs: SimulatorLog[] = [];

function logSimulatorEvent(pole_id: string, event: string, details: string) {
  simulatorLogs.push({
    timestamp: new Date().toISOString(),
    pole_id,
    event,
    details
  });
  if (simulatorLogs.length > 200) {
    simulatorLogs.shift();
  }
}

/**
 * Injects a simulated fault on the grid.
 */
export async function injectFault(type: 'span' | 'dt_fault' | 'feeder_fault', targetId: string) {
  try {
    let finalTargetId = targetId;

    // 1. Auto-pick target if 'random' requested
    if (targetId === 'random') {
      if (type === 'feeder_fault') {
        const res = await pgPool.query('SELECT feeder_id FROM feeders ORDER BY RANDOM() LIMIT 1');
        if (res.rows.length === 0) throw new Error('No feeders in DB.');
        finalTargetId = res.rows[0].feeder_id;
      } else {
        const res = await pgPool.query('SELECT dt_id FROM distribution_transformers ORDER BY RANDOM() LIMIT 1');
        if (res.rows.length === 0) throw new Error('No DTs in DB.');
        finalTargetId = res.rows[0].dt_id;
      }
    }

    console.log(`[SIMULATOR] Injecting ${type} on target ${finalTargetId}`);
    const simulatedPolesToGoDark: { pole_id: string; fw_version: string; seq: number }[] = [];

    // 2. Identify poles to make dark
    if (type === 'feeder_fault') {
      const dtRes = await pgPool.query('SELECT dt_id FROM distribution_transformers WHERE feeder_id = $1', [finalTargetId]);
      const dtIds = dtRes.rows.map(r => r.dt_id);

      for (const dId of dtIds) {
        const topo = topologyResolver.getDTTopology(dId);
        if (!topo) continue;
        for (const pId of Object.keys(topo.poles)) {
          const p = topo.poles[pId];
          if (p.has_device) {
            simulatedPolesToGoDark.push({ pole_id: pId, fw_version: '1.4.0', seq: 1000 + Math.floor(Math.random() * 5000) });
          }
        }
      }
    } else if (type === 'dt_fault') {
      const topo = topologyResolver.getDTTopology(finalTargetId);
      if (topo) {
        for (const pId of Object.keys(topo.poles)) {
          const p = topo.poles[pId];
          if (p.has_device) {
            simulatedPolesToGoDark.push({ pole_id: pId, fw_version: '1.4.0', seq: 1000 + Math.floor(Math.random() * 5000) });
          }
        }
      }
    } else {
      // Span Fault: pick a random span in the target DT's line
      const topo = topologyResolver.getDTTopology(finalTargetId);
      if (topo) {
        const poleKeys = Object.keys(topo.poles);
        // Find links
        const spans: { U: string | null; V: string }[] = [];
        for (const pId of poleKeys) {
          const node = topo.poles[pId];
          if (node.parent_id) {
            spans.push({ U: node.parent_id, V: pId });
          } else {
            spans.push({ U: null, V: pId }); // Connected directly to DT
          }
        }

        if (spans.length === 0) throw new Error(`No spans in DT ${finalTargetId}`);
        const randomSpan = spans[Math.floor(Math.random() * spans.length)];
        const downstreamRoot = randomSpan.V;

        // Traverse downstream of V and collect device-covered poles
        const getDownstreamList = (nodeId: string): string[] => {
          const list = [nodeId];
          const node = topo.poles[nodeId];
          if (node) {
            for (const childId of node.children_ids) {
              list.push(...getDownstreamList(childId));
            }
          }
          return list;
        };

        const darkPoleIds = getDownstreamList(downstreamRoot);
        for (const pId of darkPoleIds) {
          const p = topo.poles[pId];
          if (p.has_device) {
            // Assign some to be old firmware (starting with "1.2") randomly (~10%)
            const isFw12 = Math.random() < 0.1;
            simulatedPolesToGoDark.push({
              pole_id: pId,
              fw_version: isFw12 ? '1.2.4' : '1.4.2',
              seq: 1000 + Math.floor(Math.random() * 5000)
            });
          }
        }

        console.log(`[SIMULATOR] Selected span: ${randomSpan.U || 'DT'} ➔ ${randomSpan.V}. Downstream dark poles count: ${simulatedPolesToGoDark.length}`);
      }
    }

    // 3. Inject telemetry events to Redis ingestion queue
    for (const darkPole of simulatedPolesToGoDark) {
      const isFw12 = darkPole.fw_version.startsWith('1.2');

      if (isFw12) {
        logSimulatorEvent(darkPole.pole_id, 'silence', `Fw ${darkPole.fw_version} - device stopped telemetry (simulating dying gasp omission)`);
        // Just update state directly in database as dark, but do NOT push telemetry events to queue (simulates quietness)
        await pgPool.query(
          `INSERT INTO pole_state (pole_id, energized, last_seen, last_seq, fw_version, is_device_dead, suppressed_by_schedule)
           VALUES ($1, false, NOW(), $2, $3, false, false)
           ON CONFLICT (pole_id) DO UPDATE SET energized = false, last_seen = NOW()`,
          [darkPole.pole_id, darkPole.seq, darkPole.fw_version]
        );
        continue;
      }

      // Fw 1.3+ poles: send power_lost event (30% drop rate capacitor failure)
      const isDropped = Math.random() < 0.3;
      if (isDropped) {
        logSimulatorEvent(darkPole.pole_id, 'lost_capacitor', 'Power lost - telemetry failed to transmit (capacitor failure simulation)');
        // Update database state to dark directly
        await pgPool.query(
          `INSERT INTO pole_state (pole_id, energized, last_seen, last_seq, fw_version, is_device_dead, suppressed_by_schedule)
           VALUES ($1, false, NOW(), $2, $3, false, false)
           ON CONFLICT (pole_id) DO UPDATE SET energized = false, last_seen = NOW()`,
          [darkPole.pole_id, darkPole.seq, darkPole.fw_version]
        );
        continue;
      }

      // Generate actual telemetry event with random 0-90s clock skew
      const tsDelayMs = Math.floor(Math.random() * 90000);
      const skewedTs = new Date(Date.now() - tsDelayMs).toISOString();

      const telemetryMsg = {
        device_id: `KSPDB-SIM-${darkPole.pole_id}`,
        pole_id: darkPole.pole_id,
        event: 'power_lost',
        energized: false,
        ts: skewedTs,
        seq: darkPole.seq,
        battery_mv: 3300,
        rssi: -90,
        fw: darkPole.fw_version
      };

      logSimulatorEvent(darkPole.pole_id, 'power_lost', `Ingested power_lost telemetry (skew: ${Math.round(tsDelayMs/1000)}s, seq: ${darkPole.seq})`);
      await redisClient.rPush('telemetry:queue', JSON.stringify({ ...telemetryMsg, received_at: new Date().toISOString() }));

      // At-least-once duplicate simulation (10% rate)
      if (Math.random() < 0.1) {
        logSimulatorEvent(darkPole.pole_id, 'power_lost_dup', `Duplicated event sent (at-least-once delivery test, seq: ${darkPole.seq})`);
        await redisClient.rPush('telemetry:queue', JSON.stringify({ ...telemetryMsg, received_at: new Date().toISOString() }));
      }
    }

    // Trigger localization resolver immediately
    setTimeout(async () => {
      await triggerFaultLocalization();
    }, 1000);

    return { target: finalTargetId, poles_affected: simulatedPolesToGoDark.length };
  } catch (err: any) {
    console.error('Simulator injection error:', err);
    throw err;
  }
}

/**
 * Injects operational grid noise.
 */
export async function injectNoise(type: 'kill_device' | 'scheduled_outage' | 'out_of_order') {
  try {
    if (type === 'kill_device') {
      // Marks one pole device as dead without dropping power (energized = true)
      const res = await pgPool.query('SELECT pole_id FROM poles WHERE has_device = true ORDER BY RANDOM() LIMIT 1');
      if (res.rows.length === 0) throw new Error('No devices in DB.');
      const poleId = res.rows[0].pole_id;

      await pgPool.query(
        `INSERT INTO pole_state (pole_id, energized, last_seen, last_seq, fw_version, is_device_dead, suppressed_by_schedule)
         VALUES ($1, true, NOW(), 1, '1.4.2', true, false)
         ON CONFLICT (pole_id) DO UPDATE SET is_device_dead = true`,
        [poleId]
      );

      // Publish event to Redis to trigger self-healing check
      const statePayload = {
        pole_id: poleId,
        energized: true,
        is_device_dead: true,
        last_seen: new Date().toISOString(),
        last_seq: 999,
        fw_version: '1.4.2',
        suppressed_by_schedule: false
      };
      await redisClient.publish('pole:state:changed', JSON.stringify(statePayload));

      logSimulatorEvent(poleId, 'sensor_kill', 'Sensor battery depleted (<3200mV). Sensor marked dead. Power is ON.');
      return { pole_id: poleId };
    }

    if (type === 'scheduled_outage') {
      // Injects a scheduled maintenance outage for Feeder F-07-03
      // We will create the scheduled outage entry and drop all feeder poles dark
      const targetFeeder = 'F-07-03';
      const startTime = new Date();
      const endTime = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes duration

      await pgPool.query(
        `INSERT INTO scheduled_outages (scope, target_id, start_time, end_time, reason)
         VALUES ('feeder', $1, $2, $3, 'Grid cable reinforcing maintenance')`,
        [targetFeeder, startTime, endTime]
      );

      const polesRes = await pgPool.query('SELECT pole_id FROM poles WHERE feeder_id = $1 AND has_device = true', [targetFeeder]);
      
      for (const row of polesRes.rows) {
        const pId = row.pole_id;
        const msg = {
          device_id: `KSPDB-SIM-${pId}`,
          pole_id: pId,
          event: 'power_lost',
          energized: false,
          ts: new Date().toISOString(),
          seq: 100,
          battery_mv: 3400,
          rssi: -90,
          fw: '1.4.2',
          received_at: new Date().toISOString()
        };
        await redisClient.rPush('telemetry:queue', JSON.stringify(msg));
        logSimulatorEvent(pId, 'scheduled_outage_drop', 'Pole went dark during active scheduled outage window (outage ticket suppressed)');
      }

      setTimeout(async () => {
        await triggerFaultLocalization();
      }, 1000);

      return { feeder: targetFeeder, duration_minutes: 30 };
    }

    if (type === 'out_of_order') {
      // Sends out-of-order sequence events (seq lower than current state)
      const res = await pgPool.query('SELECT pole_id, last_seq FROM pole_state WHERE last_seq IS NOT NULL LIMIT 1');
      if (res.rows.length === 0) throw new Error('No active states in DB.');
      const { pole_id, last_seq } = res.rows[0];

      const outOfOrderSeq = last_seq - 5;
      const msg = {
        device_id: `KSPDB-SIM-${pole_id}`,
        pole_id,
        event: 'power_lost',
        energized: false,
        ts: new Date().toISOString(),
        seq: outOfOrderSeq,
        battery_mv: 3400,
        rssi: -90,
        fw: '1.4.2',
        received_at: new Date().toISOString()
      };

      await redisClient.rPush('telemetry:queue', JSON.stringify(msg));
      logSimulatorEvent(pole_id, 'out_of_order', `Ingested out-of-order telemetry (seq: ${outOfOrderSeq} is lower than state seq: ${last_seq} - discarded)`);
      return { pole_id, seq: outOfOrderSeq };
    }

    throw new Error('Invalid noise type.');
  } catch (err: any) {
    console.error('Noise injection error:', err);
    throw err;
  }
}

/**
 * Restores power by sending boot + power_restored signals for all currently dark poles.
 */
export async function restorePower() {
  try {
    // 1. Find all active (open) fault tickets
    const res = await pgPool.query(`
      SELECT id, affected_pole_ids FROM fault_tickets 
      WHERE status IN ('detected', 'acknowledged', 'crew_assigned', 'resolved')
    `);

    if (res.rows.length === 0) {
      return { success: false, message: 'No active simulated fault tickets to restore.' };
    }

    const uniquePoles = new Set<string>();
    for (const row of res.rows) {
      const poleIds: string[] = row.affected_pole_ids;
      poleIds.forEach(p => uniquePoles.add(p));
    }

    console.log(`[SIMULATOR] Restoring power for ${uniquePoles.size} poles.`);

    for (const pId of uniquePoles) {
      const seq = 9000 + Math.floor(Math.random() * 5000);
      const msg = {
        device_id: `KSPDB-SIM-${pId}`,
        pole_id: pId,
        event: 'power_restored',
        energized: true,
        ts: new Date().toISOString(),
        seq,
        battery_mv: 3450,
        rssi: -85,
        fw: '1.4.2',
        received_at: new Date().toISOString()
      };
      
      const bootMsg = { ...msg, event: 'boot', seq: seq + 1 };

      await redisClient.rPush('telemetry:queue', JSON.stringify(msg));
      await redisClient.rPush('telemetry:queue', JSON.stringify(bootMsg));
      
      logSimulatorEvent(pId, 'power_restored', `Restored power & enqueued boot events (seq: ${seq})`);
    }

    return { success: true, poles_restored: uniquePoles.size };
  } catch (err) {
    console.error('Power restoration error:', err);
    throw err;
  }
}

/**
 * Storm mode: injects 3 span faults on 3 different DTs simultaneously.
 */
export async function injectStormMode() {
  try {
    console.log('[SIMULATOR] Injected Storm Mode: triggering 3 simultaneous span faults.');
    const dtsRes = await pgPool.query('SELECT dt_id FROM distribution_transformers ORDER BY RANDOM() LIMIT 3');
    if (dtsRes.rows.length < 3) throw new Error('Not enough DTs seeded.');

    const targets = dtsRes.rows.map(r => r.dt_id);
    const results = [];

    for (const dtId of targets) {
      const res = await injectFault('span', dtId);
      results.push(res);
    }

    return { success: true, details: results };
  } catch (err) {
    console.error('Storm mode error:', err);
    throw err;
  }
}
