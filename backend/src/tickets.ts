import { pgPool, redisClient } from './index';
import { broadcastSSE } from './events';
import { recordFaultTicketCreated } from './perf';
import { generateFaultSummary } from './ai';
import crypto from 'crypto';

export interface FaultTicketDB {
  id: string;
  fault_id: string;
  type: string;
  status: 'detected' | 'acknowledged' | 'crew_assigned' | 'resolved' | 'verified' | 'closed';
  upstream_pole_id: string | null;
  downstream_pole_id: string;
  fault_lat: number;
  fault_lon: number;
  pincode: string;
  affected_poles: number;
  affected_households: number;
  dt_id: string;
  feeder_id: string;
  confidence: string;
  confidence_reason: string;
  topology_source: string;
  detected_at: Date;
  acknowledged_at: Date | null;
  crew_assigned_at: Date | null;
  resolved_at: Date | null;
  verified_at: Date | null;
  closed_at: Date | null;
  assigned_crew: string | null;
  resolution_notes: string | null;
  telemetry_verified: boolean;
  auto_closed: boolean;
  affected_pole_ids: string[];
}

/**
 * Handle new fault detected notifications from the engine.
 * Deduplicates tickets per DT + Upstream pole.
 */
export async function handleFaultDetected(payload: any) {
  try {
    const dt_id = payload.dt_id;
    const upstream = payload.upstream_pole_id;

    // Check for an existing open ticket covering same DT + Upstream pole
    const checkQuery = `
      SELECT id, affected_poles FROM fault_tickets
      WHERE dt_id = $1 
        AND (upstream_pole_id = $2 OR (upstream_pole_id IS NULL AND $2 IS NULL))
        AND status != 'closed'
      LIMIT 1
    `;
    const checkRes = await pgPool.query(checkQuery, [dt_id, upstream]);

    if (checkRes.rows.length > 0) {
      // Existing open ticket found: update the affected_poles count and pole IDs
      const ticketId = checkRes.rows[0].id;
      const updateQuery = `
        UPDATE fault_tickets
        SET affected_poles = $2,
            affected_households = $3,
            affected_pole_ids = $4,
            confidence = $5,
            confidence_reason = $6
        WHERE id = $1
        RETURNING *
      `;
      const updateRes = await pgPool.query(updateQuery, [
        ticketId,
        payload.affected_poles,
        payload.affected_households,
        payload.affected_pole_ids || [],
        payload.confidence,
        payload.confidence_reason
      ]);

      const updatedTicket = updateRes.rows[0];
      console.log(`[TICKETS] Updated existing open ticket ${ticketId} (affected poles: ${payload.affected_poles})`);
      
      // Broadcast update to client SSE
      broadcastSSE('ticket:updated', updatedTicket);
    } else {
      // Create a brand new ticket in 'detected' status
      const ticketId = crypto.randomUUID();

      // Generate plain-English AI Summary
      const aiSummary = await generateFaultSummary({
        type: payload.type,
        dt_id: payload.dt_id,
        feeder_id: payload.feeder_id,
        affected_households: payload.affected_households,
        pincode: payload.pincode,
        upstream_pole_id: payload.upstream_pole_id,
        downstream_pole_id: payload.downstream_pole_id,
        fault_lat: payload.fault_lat,
        fault_lon: payload.fault_lon
      });

      const insertQuery = `
        INSERT INTO fault_tickets (
          id, fault_id, type, status, upstream_pole_id, downstream_pole_id,
          fault_lat, fault_lon, pincode, affected_poles, affected_households,
          dt_id, feeder_id, confidence, confidence_reason, topology_source, 
          detected_at, affected_pole_ids, ai_summary
        ) VALUES ($1, $2, $3, 'detected', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
        RETURNING *
      `;
      
      const insertRes = await pgPool.query(insertQuery, [
        ticketId,
        payload.fault_id || crypto.randomUUID(),
        payload.type,
        payload.upstream_pole_id,
        payload.downstream_pole_id,
        payload.fault_lat,
        payload.fault_lon,
        payload.pincode,
        payload.affected_poles,
        payload.affected_households,
        payload.dt_id,
        payload.feeder_id,
        payload.confidence,
        payload.confidence_reason,
        payload.topology_source,
        new Date(payload.detected_at || Date.now()),
        payload.affected_pole_ids || [],
        aiSummary
      ]);

      const newTicket = insertRes.rows[0];
      console.log(`[TICKETS] Created new fault ticket ${ticketId} (status: detected)`);
      
      recordFaultTicketCreated(dt_id);

      // Broadcast creation to client SSE
      broadcastSSE('ticket:created', newTicket);
    }
  } catch (error) {
    console.error('[TICKETS] Error in handleFaultDetected:', error);
  }
}

/**
 * Handle telemetry restoration events (pole:state:changed where energized = true).
 * Runs auto-verification for resolved/crew-assigned tickets.
 */
export async function handleTelemetryRestoration(poleId: string) {
  try {
    // 1. Find all active tickets (resolved or crew_assigned) containing this pole
    const query = `
      SELECT id, status, affected_pole_ids, resolution_notes FROM fault_tickets
      WHERE status IN ('resolved', 'crew_assigned')
        AND $1 = ANY(affected_pole_ids)
    `;
    const res = await pgPool.query(query, [poleId]);

    if (res.rows.length === 0) return;

    console.log(`[TICKETS] Restoration detected on pole ${poleId}. Checking ${res.rows.length} tickets...`);

    for (const ticket of res.rows) {
      const affectedPoleIds: string[] = ticket.affected_pole_ids;
      
      // 2. Query state for all affected poles of this ticket
      const stateRes = await pgPool.query(
        'SELECT pole_id, energized FROM pole_state WHERE pole_id = ANY($1)',
        [affectedPoleIds]
      );
      
      // Create a state map
      const stateMap = new Map<string, boolean>();
      for (const row of stateRes.rows) {
        stateMap.set(row.pole_id, row.energized);
      }

      // Check how many are live
      const livePoles = affectedPoleIds.filter(pId => stateMap.get(pId) === true);
      const totalPoles = affectedPoleIds.length;

      // 3. Fully Restored?
      if (livePoles.length === totalPoles) {
        console.log(`[TICKETS] Ticket ${ticket.id} fully restored! Automatically promoting to verified.`);
        
        const updateQuery = `
          UPDATE fault_tickets
          SET status = 'verified',
              telemetry_verified = true,
              verified_at = NOW()
          WHERE id = $1
          RETURNING *
        `;
        const updateRes = await pgPool.query(updateQuery, [ticket.id]);
        const updatedTicket = updateRes.rows[0];

        // Broadcast to Redis ticket channel and SSE clients
        await redisClient.publish('ticket:verified', JSON.stringify(updatedTicket));
        broadcastSSE('ticket:updated', updatedTicket);
        broadcastSSE('restoration:detected', { ticket_id: ticket.id, status: 'fully_restored' });
      } else if (livePoles.length > 0) {
        // 4. Partially Restored
        const partialNote = `Partial restoration: ${livePoles.length}/${totalPoles} poles live`;
        console.log(`[TICKETS] Ticket ${ticket.id} partially restored (${livePoles.length}/${totalPoles}).`);

        let notes = ticket.resolution_notes || '';
        if (!notes.includes(partialNote)) {
          notes = notes ? `${notes}\n${partialNote}` : partialNote;
          
          const updateRes = await pgPool.query(
            `UPDATE fault_tickets 
             SET resolution_notes = $2 
             WHERE id = $1
             RETURNING *`,
            [ticket.id, notes]
          );

          broadcastSSE('ticket:updated', updateRes.rows[0]);
        }
        
        broadcastSSE('restoration:detected', {
          ticket_id: ticket.id,
          status: 'partially_restored',
          live_count: livePoles.length,
          total_count: totalPoles
        });
      }
    }
  } catch (error) {
    console.error('[TICKETS] Error in handleTelemetryRestoration:', error);
  }
}

/**
 * Moves ticket to Acknowledged state.
 */
export async function acknowledgeTicket(id: string) {
  const dbRes = await pgPool.query(
    `UPDATE fault_tickets 
     SET status = 'acknowledged', acknowledged_at = COALESCE(acknowledged_at, NOW())
     WHERE id = $1 
     RETURNING *`,
    [id]
  );
  if (dbRes.rows.length === 0) {
    return { success: false, status: 404, error: 'Ticket not found.' };
  }
  const updatedTicket = dbRes.rows[0];
  broadcastSSE('ticket:updated', updatedTicket);
  return { success: true, ticket: updatedTicket };
}

/**
 * Moves ticket to Crew Assigned state.
 */
export async function assignCrew(id: string, crewName: string) {
  const dbRes = await pgPool.query(
    `UPDATE fault_tickets 
     SET status = 'crew_assigned', assigned_crew = $2, crew_assigned_at = COALESCE(crew_assigned_at, NOW())
     WHERE id = $1 
     RETURNING *`,
    [id, crewName]
  );
  if (dbRes.rows.length === 0) {
    return { success: false, status: 404, error: 'Ticket not found.' };
  }
  const updatedTicket = dbRes.rows[0];
  broadcastSSE('ticket:updated', updatedTicket);
  return { success: true, ticket: updatedTicket };
}

/**
 * Moves ticket to Resolved state (with telemetry check).
 */
export async function resolveTicket(id: string, notes: string | null) {
  // 1. Fetch ticket details
  const ticketRes = await pgPool.query(
    'SELECT affected_pole_ids, resolution_notes FROM fault_tickets WHERE id = $1',
    [id]
  );
  
  if (ticketRes.rows.length === 0) {
    return { success: false, status: 404, error: 'Ticket not found.' };
  }
  const ticket = ticketRes.rows[0];

  // 2. Resolve guard check: Are any affected poles still dark (energized = false, not dead)?
  const darkPolesRes = await pgPool.query(
    `SELECT pole_id FROM pole_state 
     WHERE pole_id = ANY($1) 
       AND energized = false 
       AND is_device_dead = false`,
    [ticket.affected_pole_ids]
  );

  if (darkPolesRes.rows.length > 0) {
    const darkPoleIds = darkPolesRes.rows.map(r => r.pole_id).join(', ');
    return {
      success: false,
      status: 409,
      error: `Cannot mark resolved: poles ${darkPoleIds} are still dark per telemetry.`
    };
  }

  // 3. Mark ticket resolved
  const dbRes = await pgPool.query(
    `UPDATE fault_tickets 
     SET status = 'resolved', resolution_notes = $2, resolved_at = COALESCE(resolved_at, NOW())
     WHERE id = $1 
     RETURNING *`,
    [id, notes || ticket.resolution_notes]
  );

  const updatedTicket = dbRes.rows[0];
  broadcastSSE('ticket:updated', updatedTicket);
  return { success: true, ticket: updatedTicket };
}

/**
 * Moves ticket to Closed state. Only allowed from Verified state.
 */
export async function closeTicket(id: string) {
  const ticketRes = await pgPool.query(
    'SELECT status FROM fault_tickets WHERE id = $1',
    [id]
  );
  
  if (ticketRes.rows.length === 0) {
    return { success: false, status: 404, error: 'Ticket not found.' };
  }
  
  if (ticketRes.rows[0].status !== 'verified') {
    return {
      success: false,
      status: 400,
      error: `Cannot close ticket: current status is '${ticketRes.rows[0].status}', must be 'verified' before closing.`
    };
  }

  const dbRes = await pgPool.query(
    `UPDATE fault_tickets 
     SET status = 'closed', closed_at = COALESCE(closed_at, NOW())
     WHERE id = $1 
     RETURNING *`,
    [id]
  );

  const updatedTicket = dbRes.rows[0];
  broadcastSSE('ticket:updated', updatedTicket);
  return { success: true, ticket: updatedTicket };
}
