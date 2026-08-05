import { pgPool, redisClient } from './index';
import { topologyResolver, DTTopology, PoleNode } from './topology';
import crypto from 'crypto';

export interface PoleState {
  pole_id: string;
  energized: boolean;
  is_device_dead: boolean;
  suppressed_by_schedule: boolean;
  last_seq?: number;
  fw_version?: string;
}

export interface PoleStateMap {
  [pole_id: string]: PoleState;
}

export interface FaultTicket {
  fault_id: string;
  type: 'span' | 'dt_fault' | 'feeder_fault';
  upstream_pole_id: string | null;
  downstream_pole_id: string;
  fault_lat: number;
  fault_lon: number;
  pincode: string;
  affected_poles: number;
  affected_households: number;
  dt_id: string;
  feeder_id: string;
  confidence: 'high' | 'medium' | 'low';
  confidence_reason: string;
  topology_source: 'recorded' | 'inferred';
  detected_at: string;
  affected_pole_ids: string[];
}

// In-memory debounce state: maps dt_id -> timestamp (ms) when first dark signal was detected
const firstDarkSignalTime = new Map<string, number>();

/**
 * Triggers the fault localization engine.
 * Fetches the current states from the database, groups them, handles debouncing, and localizes faults.
 */
export async function triggerFaultLocalization() {
  try {
    // 1. Fetch current pole states from DB
    const stateRes = await pgPool.query(
      'SELECT pole_id, energized, is_device_dead, suppressed_by_schedule, last_seq, fw_version FROM pole_state'
    );
    
    const states: PoleStateMap = {};
    for (const row of stateRes.rows) {
      states[row.pole_id] = {
        pole_id: row.pole_id,
        energized: row.energized,
        is_device_dead: row.is_device_dead,
        suppressed_by_schedule: row.suppressed_by_schedule,
        last_seq: row.last_seq,
        fw_version: row.fw_version
      };
    }

    // 2. Fetch all registered poles to get mappings to DTs and feeders
    const poleMapRes = await pgPool.query(
      'SELECT pole_id, dt_id, feeder_id, pincode FROM poles'
    );
    const poleInfoMap = new Map<string, { dt_id: string; feeder_id: string; pincode: string }>();
    for (const row of poleMapRes.rows) {
      poleInfoMap.set(row.pole_id, {
        dt_id: row.dt_id,
        feeder_id: row.feeder_id,
        pincode: row.pincode || '560001'
      });
    }

    // 3. Process feeder-level outages first
    const feederListRes = await pgPool.query('SELECT feeder_id FROM feeders');
    const activeFeederFaults = new Set<string>();

    for (const feederRow of feederListRes.rows) {
      const feederId = feederRow.feeder_id;
      const dtIds = topologyResolver.getFeederDTs(feederId);
      
      if (dtIds.length === 0) continue;

      let totalMonitoredPoles = 0;
      let darkMonitoredPoles = 0;
      let totalPolesCount = 0;
      let totalHouseholds = 0;

      for (const dtId of dtIds) {
        const topo = topologyResolver.getDTTopology(dtId);
        if (!topo) continue;
        
        totalHouseholds += topo.households_served;
        
        for (const pId of Object.keys(topo.poles)) {
          totalPolesCount++;
          const poleNode = topo.poles[pId];
          const s = states[pId];
          
          // A pole is monitored if it exists, is not dead, is not suppressed, and has a device
          if (poleNode.has_device && s && !s.is_device_dead && !s.suppressed_by_schedule) {
            totalMonitoredPoles++;
            if (!s.energized) {
              darkMonitoredPoles++;
            }
          }
        }
      }

      // Feeder fault: All monitored poles on every DT of this feeder are dark
      if (totalMonitoredPoles > 0 && darkMonitoredPoles === totalMonitoredPoles) {
        activeFeederFaults.add(feederId);
        
        // Check if we already have an active feeder fault ticket
        const existingFeederRes = await pgPool.query(
          `SELECT id FROM fault_tickets 
           WHERE feeder_id = $1 AND type = 'feeder_fault' AND status != 'closed' AND status != 'verified' 
           LIMIT 1`,
          [feederId]
        );
        if (existingFeederRes.rows.length > 0) {
          continue;
        }
        
        const feederPoleIds: string[] = [];
        for (const dId of dtIds) {
          const t = topologyResolver.getDTTopology(dId);
          if (t) feederPoleIds.push(...Object.keys(t.poles));
        }

        // Generate Feeder Fault Ticket
        const ticket: FaultTicket = {
          fault_id: crypto.randomUUID(),
          type: 'feeder_fault',
          upstream_pole_id: null,
          downstream_pole_id: `All poles on Feeder ${feederId}`,
          fault_lat: 12.9716, // Center coordinate fallback
          fault_lon: 77.5946,
          pincode: '560001',
          affected_poles: totalPolesCount,
          affected_households: totalHouseholds,
          dt_id: 'ALL',
          feeder_id: feederId,
          confidence: 'high',
          confidence_reason: 'All monitored poles on feeder are dark simultaneously.',
          topology_source: 'recorded',
          detected_at: new Date().toISOString(),
          affected_pole_ids: feederPoleIds
        };

        console.log(`[FAULT ENGINE] Feeder fault detected on feeder ${feederId}. Publishing ticket...`);
        await redisClient.publish('fault:detected', JSON.stringify(ticket));
      }
    }

    // 4. Process DT-level or span-level faults
    const allDTs = topologyResolver.getAllDTTopologies();

    for (const topo of allDTs) {
      const dtId = topo.dt_id;

      // If this DT's feeder is already flagged with a feeder fault, skip
      if (activeFeederFaults.has(topo.feeder_id)) {
        continue;
      }

      // Check if there are dark monitored poles in this DT
      let darkPolesCount = 0;
      let monitoredPolesCount = 0;

      for (const pId of Object.keys(topo.poles)) {
        const poleNode = topo.poles[pId];
        const s = states[pId];
        if (poleNode.has_device && s && !s.is_device_dead && !s.suppressed_by_schedule) {
          monitoredPolesCount++;
          if (!s.energized) {
            darkPolesCount++;
          }
        }
      }

      // If at least one monitored pole is dark, manage debouncing
      if (monitoredPolesCount > 0 && darkPolesCount > 0) {
        if (!firstDarkSignalTime.has(dtId)) {
          firstDarkSignalTime.set(dtId, Date.now());
          console.log(`[FAULT ENGINE] DT ${dtId} first dark signal detected. Starting 45s debounce...`);
          continue;
        }

        const elapsed = Date.now() - firstDarkSignalTime.get(dtId)!;
        if (elapsed < 45000) {
          // Debounce active
          continue;
        }

        // Debounce elapsed. Localize faults for this DT!
        await localizeFaultsForDT(topo, states, poleInfoMap);
      } else {
        // No dark signals, clear debounce timer
        firstDarkSignalTime.delete(dtId);
      }
    }

  } catch (error) {
    console.error('Error during fault localization run:', error);
  }
}

/**
 * Localizes faults within a single DT topology.
 */
export async function localizeFaultsForDT(
  topo: DTTopology, 
  states: PoleStateMap,
  poleInfoMap: Map<string, { dt_id: string; feeder_id: string; pincode: string }>
) {
  const dtId = topo.dt_id;
  const totalPolesCount = Object.keys(topo.poles).length;

  // Fetch existing active tickets for this DT to prevent duplicate detection
  const activeTicketsRes = await pgPool.query(
    `SELECT upstream_pole_id, downstream_pole_id, type 
     FROM fault_tickets 
     WHERE dt_id = $1 AND status != 'closed' AND status != 'verified'`,
    [dtId]
  );
  
  const existingDTFaults = new Set<string>();
  const existingSpanFaults = new Set<string>();
  
  for (const row of activeTicketsRes.rows) {
    if (row.type === 'dt_fault') {
      existingDTFaults.add(dtId);
    } else if (row.type === 'span') {
      existingSpanFaults.add(`${row.upstream_pole_id || 'DT'}:${row.downstream_pole_id}`);
    }
  }

  // 1. Check if all monitored poles are dark -> DT Fault
  let monitoredPoles: string[] = [];
  let darkMonitoredPoles: string[] = [];

  for (const pId of Object.keys(topo.poles)) {
    const s = states[pId];
    const poleNode = topo.poles[pId];
    if (poleNode.has_device && s && !s.is_device_dead && !s.suppressed_by_schedule) {
      monitoredPoles.push(pId);
      if (!s.energized) {
        darkMonitoredPoles.push(pId);
      }
    }
  }

  if (monitoredPoles.length > 0 && darkMonitoredPoles.length === monitoredPoles.length) {
    if (existingDTFaults.has(dtId)) {
      // Already has active ticket, skip
      return;
    }
    // DT Fault
    const info = poleInfoMap.get(monitoredPoles[0]) || { pincode: '560001' };
    const ticket: FaultTicket = {
      fault_id: crypto.randomUUID(),
      type: 'dt_fault',
      upstream_pole_id: null,
      downstream_pole_id: `All poles under DT ${dtId}`,
      fault_lat: topo.lat,
      fault_lon: topo.lon,
      pincode: info.pincode,
      affected_poles: totalPolesCount,
      affected_households: topo.households_served,
      dt_id: dtId,
      feeder_id: topo.feeder_id,
      confidence: topo.topology_source === 'recorded' ? 'high' : 'low',
      confidence_reason: 'All monitored poles under DT went dark simultaneously.',
      topology_source: topo.topology_source,
      detected_at: new Date().toISOString(),
      affected_pole_ids: Object.keys(topo.poles)
    };

    console.log(`[FAULT ENGINE] DT Fault detected on DT ${dtId}. Publishing ticket...`);
    await redisClient.publish('fault:detected', JSON.stringify(ticket));
    return;
  }

  // 2. Traversal Route: Find Span Faults & Dead Sensors
  const candidateSpans: { U: string | null; V: string }[] = [];

  // Helper to bypass skipped nodes recursively and find effective downstream nodes
  const getEffectiveChildren = (nodeId: string): string[] => {
    const node = topo.poles[nodeId];
    if (!node) return [];

    const effective: string[] = [];
    for (const childId of node.children_ids) {
      const cState = states[childId];
      const childNode = topo.poles[childId];
      if (childNode.has_device && cState && !cState.is_device_dead && !cState.suppressed_by_schedule) {
        effective.push(childId);
      } else {
        effective.push(...getEffectiveChildren(childId));
      }
    }
    return effective;
  };

  // Find effective roots of the tree
  const getEffectiveRoots = (): string[] => {
    const effective: string[] = [];
    for (const rootId of topo.roots) {
      const rState = states[rootId];
      const rootNode = topo.poles[rootId];
      if (rootNode.has_device && rState && !rState.is_device_dead && !rState.suppressed_by_schedule) {
        effective.push(rootId);
      } else {
        effective.push(...getEffectiveChildren(rootId));
      }
    }
    return effective;
  };

  const effectiveRoots = getEffectiveRoots();

  // Recursive tree walker
  const walk = async (uId: string) => {
    const uState = states[uId];
    if (!uState || !uState.energized) return; // Only walk from live nodes

    const children = getEffectiveChildren(uId);

    for (const vId of children) {
      const vState = states[vId];
      if (!vState) continue;

      if (!vState.energized) {
        // vId is dark! Check if it is a dead sensor (Case D)
        const vChildren = getEffectiveChildren(vId);
        const isDeadSensor = vChildren.length > 0 && vChildren.every(cId => states[cId] && states[cId].energized);

        if (isDeadSensor) {
          // Self-heal: mark sensor dead in DB, publish state event, and bypass
          console.log(`[FAULT ENGINE] Dead sensor detected on pole ${vId}. Initiating self-heal...`);
          await markSensorDead(vId, uState.last_seq || 0, uState.fw_version || '1.0');
          // Since its children are live, the grid path is actually live downstream, so walk V's children
          for (const cId of vChildren) {
            await walk(cId);
          }
        } else {
          // It's a real line fault on span (uId -> vId)
          candidateSpans.push({ U: uId, V: vId });
        }
      } else {
        // vId is live, continue walking down
        await walk(vId);
      }
    }
  };

  // Walk from the DT to the effective roots
  for (const rootId of effectiveRoots) {
    const rState = states[rootId];
    if (rState) {
      if (!rState.energized) {
        const rChildren = getEffectiveChildren(rootId);
        const isDeadSensor = rChildren.length > 0 && rChildren.every(cId => states[cId] && states[cId].energized);

        if (isDeadSensor) {
          console.log(`[FAULT ENGINE] Dead sensor detected on root pole ${rootId}. Initiating self-heal...`);
          await markSensorDead(rootId, rState.last_seq || 0, rState.fw_version || '1.0');
          for (const cId of rChildren) {
            await walk(cId);
          }
        } else {
          // Fault between DT and the root pole
          candidateSpans.push({ U: null, V: rootId });
        }
      } else {
        await walk(rootId);
      }
    }
  }

  // Handle Ambiguity on Inferred Topologies (Case: multiple candidate spans close by)
  if (topo.topology_source === 'inferred' && candidateSpans.length > 1) {
    // Check if transition spans are within 50m of each other
    let isAmbiguous = false;
    for (let i = 0; i < candidateSpans.length; i++) {
      for (let j = i + 1; j < candidateSpans.length; j++) {
        const spanA = candidateSpans[i];
        const spanB = candidateSpans[j];

        const coordA = getSpanMidpoint(topo, spanA.U, spanA.V);
        const coordB = getSpanMidpoint(topo, spanB.U, spanB.V);
        
        const dist = getDistanceInMeters(coordA.lat, coordA.lon, coordB.lat, coordB.lon);
        if (dist < 50) {
          isAmbiguous = true;
          break;
        }
      }
    }

    if (isAmbiguous) {
      // Collapse into a single range ticket
      const firstSpan = candidateSpans[0];
      const lastSpan = candidateSpans[candidateSpans.length - 1];
      
      const rangeKey = `${firstSpan.U || 'DT'}:${firstSpan.V} to ${lastSpan.V}`;
      if (existingSpanFaults.has(rangeKey)) {
        return;
      }

      const midpoint = getSpanMidpoint(topo, firstSpan.U, firstSpan.V);
      const info = poleInfoMap.get(firstSpan.V) || { pincode: '560001' };

      const ambAffectedPoleIds = Array.from(
        new Set(candidateSpans.flatMap(cs => getDarkDownstreamPoleIds(topo, cs.V, states)))
      );

      const ticket: FaultTicket = {
        fault_id: crypto.randomUUID(),
        type: 'span',
        upstream_pole_id: firstSpan.U || `DT-${dtId}`,
        downstream_pole_id: `${firstSpan.V} to ${lastSpan.V}`,
        fault_lat: midpoint.lat,
        fault_lon: midpoint.lon,
        pincode: info.pincode,
        affected_poles: countTotalDarkDownstream(topo, firstSpan.V, states),
        affected_households: Math.round((countTotalDarkDownstream(topo, firstSpan.V, states) / totalPolesCount) * topo.households_served),
        dt_id: dtId,
        feeder_id: topo.feeder_id,
        confidence: 'low',
        confidence_reason: 'Ambiguous boundary between multiple spans in inferred topology.',
        topology_source: 'inferred',
        detected_at: new Date().toISOString(),
        affected_pole_ids: ambAffectedPoleIds
      };

      console.log(`[FAULT ENGINE] Inferred Ambiguous Span Fault detected. Range: ${firstSpan.V} to ${lastSpan.V}. Publishing...`);
      await redisClient.publish('fault:detected', JSON.stringify(ticket));
      return;
    }
  }

  // Create separate tickets for distinct confirmed faults
  for (const span of candidateSpans) {
    const uId = span.U;
    const vId = span.V;
    
    const spanKey = `${uId || 'DT'}:${vId}`;
    if (existingSpanFaults.has(spanKey)) {
      continue;
    }

    const midpoint = getSpanMidpoint(topo, uId, vId);
    const info = poleInfoMap.get(vId) || { pincode: '560001' };

    // Score confidence
    let confidence: 'high' | 'medium' | 'low' = 'high';
    let confidenceReason = 'Recorded topology with clean live/dark boundary.';

    if (topo.topology_source === 'inferred') {
      confidence = 'low';
      confidenceReason = 'Topology is inferred.';
    } else {
      // Check if boundary poles are missing devices
      const uNode = uId ? topo.poles[uId] : null;
      const vNode = topo.poles[vId];
      
      const uHasDevice = uNode ? uNode.has_device : true;
      const vHasDevice = vNode.has_device;

      if (!uHasDevice || !vHasDevice) {
        confidence = 'low';
        confidenceReason = 'Boundary poles missing devices.';
      } else {
        // Check for dead sensors near the boundary
        let hasDeadSensorsNear = false;
        
        // Check siblings or children
        const neighbors = [
          ...(uId ? topo.poles[uId].children_ids : []),
          ...(vNode.children_ids)
        ];
        
        for (const nId of neighbors) {
          const s = states[nId];
          if (s && s.is_device_dead) {
            hasDeadSensorsNear = true;
            break;
          }
        }

        if (hasDeadSensorsNear) {
          confidence = 'medium';
          confidenceReason = 'Recorded topology, but dead sensors detected near boundary.';
        }
      }
    }

    const affectedPoles = countTotalDarkDownstream(topo, vId, states);
    const affectedHouseholds = Math.round((affectedPoles / totalPolesCount) * topo.households_served);
    const spanAffectedPoleIds = getDarkDownstreamPoleIds(topo, vId, states);

    const ticket: FaultTicket = {
      fault_id: crypto.randomUUID(),
      type: 'span',
      upstream_pole_id: uId,
      downstream_pole_id: vId,
      fault_lat: midpoint.lat,
      fault_lon: midpoint.lon,
      pincode: info.pincode,
      affected_poles: affectedPoles,
      affected_households: affectedHouseholds,
      dt_id: dtId,
      feeder_id: topo.feeder_id,
      confidence,
      confidence_reason: confidenceReason,
      topology_source: topo.topology_source,
      detected_at: new Date().toISOString(),
      affected_pole_ids: spanAffectedPoleIds
    };

    console.log(`[FAULT ENGINE] Span fault detected on ${uId || 'DT'} -> ${vId}. Publishing ticket...`);
    await redisClient.publish('fault:detected', JSON.stringify(ticket));
  }
}

/**
 * Updates DB and publishes a state change to mark a dead sensor.
 */
async function markSensorDead(poleId: string, lastSeq: number, fwVersion: string) {
  try {
    await pgPool.query(
      `UPDATE pole_state 
       SET is_device_dead = true 
       WHERE pole_id = $1`,
      [poleId]
    );

    const publishPayload = {
      pole_id: poleId,
      energized: false, // Treat dead devices as non-energized/offline
      is_device_dead: true,
      last_seen: new Date().toISOString(),
      last_seq: lastSeq,
      fw_version: fwVersion,
      suppressed_by_schedule: false
    };

    await redisClient.publish('pole:state:changed', JSON.stringify(publishPayload));
  } catch (err) {
    console.error(`Failed to self-heal dead sensor for pole ${poleId}:`, err);
  }
}

/**
 * Returns the midpoint coordinates of a span.
 */
function getSpanMidpoint(topo: DTTopology, uId: string | null, vId: string): { lat: number; lon: number } {
  const vNode = topo.poles[vId];
  if (!uId) {
    // Span between DT and root pole. Use DT coordinate as upstream.
    return {
      lat: (topo.lat + vNode.lat) / 2,
      lon: (topo.lon + vNode.lon) / 2
    };
  }
  const uNode = topo.poles[uId];
  return {
    lat: (uNode.lat + vNode.lat) / 2,
    lon: (uNode.lon + vNode.lon) / 2
  };
}

/**
 * Calculates Euclidean distance in meters.
 */
function getDistanceInMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat1 - lat2) * 111000;
  const dLon = (lon1 - lon2) * 108000;
  return Math.sqrt(dLat * dLat + dLon * dLon);
}

/**
 * Recursively counts the total number of dark descendant poles including the starting node.
 */
function countTotalDarkDownstream(topo: DTTopology, rootId: string, states: PoleStateMap): number {
  let count = 0;
  const s = states[rootId];
  if (s && !s.energized) {
    count++;
  }
  
  const node = topo.poles[rootId];
  if (node) {
    for (const childId of node.children_ids) {
      count += countTotalDarkDownstream(topo, childId, states);
    }
  }
  return count;
}

/**
 * Recursively finds all dark downstream pole IDs.
 */
export function getDarkDownstreamPoleIds(topo: DTTopology, rootId: string, states: PoleStateMap): string[] {
  const ids: string[] = [];
  const s = states[rootId];
  if (s && !s.energized) {
    ids.push(rootId);
  }
  
  const node = topo.poles[rootId];
  if (node) {
    for (const childId of node.children_ids) {
      ids.push(...getDarkDownstreamPoleIds(topo, childId, states));
    }
  }
  return ids;
}
