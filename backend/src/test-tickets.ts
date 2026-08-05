import { pgPool, redisClient } from './index';
import * as eventsModule from './events';
import {
  handleFaultDetected,
  handleTelemetryRestoration,
  acknowledgeTicket,
  assignCrew,
  resolveTicket,
  closeTicket,
  FaultTicketDB
} from './tickets';

// Mock DB states
let mockTickets: any[] = [];
let mockPoleStates: { [id: string]: { energized: boolean; is_device_dead: boolean } } = {};

// Event intercept containers
let sseBroadcasts: { event: string; data: any }[] = [];
let redisPublishes: { channel: string; message: string }[] = [];

// Intercept Redis Publish calls
(redisClient as any).publish = async (channel: string, message: string) => {
  redisPublishes.push({ channel, message });
  return 1;
};

// Intercept SSE Broadcasts
(eventsModule as any).broadcastSSE = (event: string, data: any) => {
  sseBroadcasts.push({ event, data });
};

// Intercept PG Client Pool query execution to run on mock DB
(pgPool as any).query = async (text: string, params?: any[]) => {
  const p = params || [];

  // 1. SELECT check open ticket in handleFaultDetected
  if (text.includes('SELECT id, affected_poles FROM fault_tickets')) {
    const dtId = p[0];
    const upstream = p[1];
    const found = mockTickets.find(t => 
      t.dt_id === dtId && 
      t.upstream_pole_id === upstream && 
      t.status !== 'closed'
    );
    return { rows: found ? [found] : [] } as any;
  }

  // 2. SELECT tickets containing poleId in handleTelemetryRestoration
  if (text.includes("status IN ('resolved', 'crew_assigned')") && text.includes('ANY(affected_pole_ids)')) {
    const poleId = p[0];
    const found = mockTickets.filter(t => 
      ['resolved', 'crew_assigned'].includes(t.status) && 
      t.affected_pole_ids.includes(poleId)
    );
    return { rows: found } as any;
  }

  // 3. SELECT pole states for affected poles
  if (text.includes('SELECT pole_id, energized FROM pole_state')) {
    const poleIds = p[0] as string[];
    const rows = poleIds.map(pId => ({
      pole_id: pId,
      energized: mockPoleStates[pId] ? mockPoleStates[pId].energized : true
    }));
    return { rows } as any;
  }

  // 4. SELECT dark poles for resolve guard
  if (text.includes('SELECT pole_id FROM pole_state') && text.includes('energized = false')) {
    const poleIds = p[0] as string[];
    const rows = poleIds
      .filter(pId => {
        const state = mockPoleStates[pId] || { energized: true, is_device_dead: false };
        return !state.energized && !state.is_device_dead;
      })
      .map(pId => ({ pole_id: pId }));
    return { rows } as any;
  }

  // 5. SELECT single ticket detail
  if (text.includes('SELECT affected_pole_ids, resolution_notes FROM fault_tickets WHERE id = $1') ||
      text.includes('SELECT status FROM fault_tickets WHERE id = $1')) {
    const id = p[0];
    const found = mockTickets.find(t => t.id === id);
    return { rows: found ? [found] : [] } as any;
  }

  // 6. INSERT new ticket
  if (text.includes('INSERT INTO fault_tickets')) {
    const row = {
      id: p[0],
      fault_id: p[1],
      type: p[2],
      status: 'detected',
      upstream_pole_id: p[3],
      downstream_pole_id: p[4],
      fault_lat: p[5],
      fault_lon: p[6],
      pincode: p[7],
      affected_poles: p[8],
      affected_households: p[9],
      dt_id: p[10],
      feeder_id: p[11],
      confidence: p[12],
      confidence_reason: p[13],
      topology_source: p[14],
      detected_at: p[15],
      acknowledged_at: null,
      crew_assigned_at: null,
      resolved_at: null,
      verified_at: null,
      closed_at: null,
      assigned_crew: null,
      resolution_notes: null,
      telemetry_verified: false,
      auto_closed: false,
      affected_pole_ids: p[16] || [],
      ai_summary: p[17] || null
    };
    mockTickets.push(row);
    return { rows: [row] } as any;
  }

  // 7. UPDATE: Acknowledge ticket
  if (text.includes('UPDATE fault_tickets') && text.includes("status = 'acknowledged'")) {
    const id = p[0];
    const found = mockTickets.find(t => t.id === id);
    if (found) {
      found.status = 'acknowledged';
      found.acknowledged_at = new Date();
    }
    return { rows: found ? [found] : [] } as any;
  }

  // 8. UPDATE: Assign crew
  if (text.includes('UPDATE fault_tickets') && text.includes("status = 'crew_assigned'")) {
    const id = p[0];
    const crewName = p[1];
    const found = mockTickets.find(t => t.id === id);
    if (found) {
      found.status = 'crew_assigned';
      found.assigned_crew = crewName;
      found.crew_assigned_at = new Date();
    }
    return { rows: found ? [found] : [] } as any;
  }

  // 9. UPDATE: Resolve ticket
  if (text.includes('UPDATE fault_tickets') && text.includes("status = 'resolved'")) {
    const id = p[0];
    const notes = p[1];
    const found = mockTickets.find(t => t.id === id);
    if (found) {
      found.status = 'resolved';
      found.resolution_notes = notes;
      found.resolved_at = new Date();
    }
    return { rows: found ? [found] : [] } as any;
  }

  // 10. UPDATE: Close ticket
  if (text.includes('UPDATE fault_tickets') && text.includes("status = 'closed'")) {
    const id = p[0];
    const found = mockTickets.find(t => t.id === id);
    if (found) {
      found.status = 'closed';
      found.closed_at = new Date();
    }
    return { rows: found ? [found] : [] } as any;
  }

  // 11. UPDATE: Auto verify ticket
  if (text.includes('UPDATE fault_tickets') && text.includes("status = 'verified'")) {
    const id = p[0];
    const found = mockTickets.find(t => t.id === id);
    if (found) {
      found.status = 'verified';
      found.telemetry_verified = true;
      found.verified_at = new Date();
    }
    return { rows: found ? [found] : [] } as any;
  }

  // 12. UPDATE: Add partial restoration note
  if (text.includes('UPDATE fault_tickets') && text.includes('resolution_notes = $2')) {
    const id = p[0];
    const notes = p[1];
    const found = mockTickets.find(t => t.id === id);
    if (found) {
      found.resolution_notes = notes;
    }
    return { rows: found ? [found] : [] } as any;
  }

  // 13. UPDATE: Update duplicate ticket fields
  if (text.includes('UPDATE fault_tickets') && text.includes('affected_poles = $2')) {
    const id = p[0];
    const affectedPoles = p[1];
    const affectedHouseholds = p[2];
    const affectedPoleIds = p[3];
    const found = mockTickets.find(t => t.id === id);
    if (found) {
      found.affected_poles = affectedPoles;
      found.affected_households = affectedHouseholds;
      found.affected_pole_ids = affectedPoleIds;
    }
    return { rows: found ? [found] : [] } as any;
  }

  return { rows: [] } as any;
};

// Reset mocks before each test
function resetMocks() {
  mockTickets = [];
  mockPoleStates = {};
  sseBroadcasts = [];
  redisPublishes = [];
}

// Assert helper
function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`  [\u001b[31mFAIL\u001b[0m] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  console.log(`  [\u001b[32mPASS\u001b[0m] ${message}`);
}

async function runTicketTests() {
  console.log('==================================================');
  console.log('         KSPDB FAULT TICKET LIFECYCLE TESTS       ');
  console.log('==================================================');

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Auto-creation and deduplication on fault:detected
    // ------------------------------------------------------------------------
    console.log('\nTest 1: Auto-creation & deduplication on fault detection...');
    resetMocks();

    const faultPayload = {
      fault_id: 'fault-1',
      dt_id: 'DT-01',
      feeder_id: 'FEEDER-01',
      type: 'span',
      upstream_pole_id: 'P-1',
      downstream_pole_id: 'P-2',
      fault_lat: 12.97,
      fault_lon: 77.59,
      pincode: '560001',
      affected_poles: 2,
      affected_households: 25,
      confidence: 'high',
      confidence_reason: 'Recorded clean boundary',
      topology_source: 'recorded',
      detected_at: new Date().toISOString(),
      affected_pole_ids: ['P-1', 'P-2']
    };

    // 1. Send first detection: creates new ticket
    await handleFaultDetected(faultPayload);
    assert(mockTickets.length === 1, 'Fault ticket was auto-created');
    assert(mockTickets[0].status === 'detected', 'Initial ticket status is "detected"');
    assert(sseBroadcasts.some(b => b.event === 'ticket:created'), 'SSE client received "ticket:created" event');

    // 2. Send second detection: deduplicates and updates instead of recreating
    sseBroadcasts = [];
    const updatedPayload = { ...faultPayload, affected_poles: 3, affected_pole_ids: ['P-1', 'P-2', 'P-3'] };
    await handleFaultDetected(updatedPayload);

    assert(mockTickets.length === 1, 'Deduplication success: no duplicate ticket created');
    assert(mockTickets[0].affected_poles === 3, 'Affected count updated successfully');
    assert(sseBroadcasts.some(b => b.event === 'ticket:updated'), 'SSE client received "ticket:updated" event on duplicate run');

    // ------------------------------------------------------------------------
    // TEST 2: Outage resolution guard (cannot resolve dark poles)
    // ------------------------------------------------------------------------
    console.log('\nTest 2: Resolve guard checking (cannot resolve dark poles)...');
    resetMocks();

    const ticketId = 't-resolve-guard';
    mockTickets = [{
      id: ticketId,
      status: 'crew_assigned',
      affected_pole_ids: ['P-10', 'P-11'],
      resolution_notes: null
    }];

    // Set state: P-10 is live, P-11 is dark
    mockPoleStates = {
      'P-10': { energized: true, is_device_dead: false },
      'P-11': { energized: false, is_device_dead: false }
    };

    // Try resolving while P-11 is still dark
    let res = await resolveTicket(ticketId, 'Fixed fuses');
    assert(res.success === false, 'Cannot mark resolved while poles are dark');
    assert(res.status === 409, 'Returns HTTP 409 Conflict status');
    assert(res.error!.includes('poles P-11 are still dark'), 'Response details the dark poles');

    // Turn P-11 live
    mockPoleStates['P-11'].energized = true;

    // Retry resolving
    res = await resolveTicket(ticketId, 'Fixed fuses');
    assert(res.success === true, 'Successfully resolved when all poles are energized');
    assert(res.ticket!.status === 'resolved', 'Ticket status updated to "resolved"');
    assert(sseBroadcasts.some(b => b.event === 'ticket:updated'), 'SSE broadcast fired for status update');

    // ------------------------------------------------------------------------
    // TEST 3: Telemetry Auto-Verification Flow
    // ------------------------------------------------------------------------
    console.log('\nTest 3: Telemetry Auto-Verification Flow (Restorations)...');
    resetMocks();

    const test3TicketId = 't-auto-verify';
    mockTickets = [{
      id: test3TicketId,
      status: 'resolved',
      affected_pole_ids: ['P-20', 'P-21'],
      resolution_notes: 'Crew notes'
    }];

    mockPoleStates = {
      'P-20': { energized: false, is_device_dead: false },
      'P-21': { energized: false, is_device_dead: false }
    };

    // 1. Partial Restoration: P-20 comes back online
    mockPoleStates['P-20'].energized = true;
    await handleTelemetryRestoration('P-20');

    assert(mockTickets[0].status === 'resolved', 'Status remains resolved on partial restoration');
    assert(mockTickets[0].resolution_notes.includes('Partial restoration: 1/2 poles live'), 'Partial restoration note added to resolution_notes');
    assert(sseBroadcasts.some(b => b.event === 'restoration:detected' && b.data.status === 'partially_restored'), 'SSE broadcast partial restoration data');

    // 2. Full Restoration: P-21 comes back online
    sseBroadcasts = [];
    mockPoleStates['P-21'].energized = true;
    await handleTelemetryRestoration('P-21');

    assert(mockTickets[0].status === 'verified', 'Status auto-promoted to "verified" on complete restoration');
    assert(mockTickets[0].telemetry_verified === true, 'telemetry_verified flag marked true');
    assert(redisPublishes.some(p => p.channel === 'ticket:verified'), 'Redis pub/sub broadasted on ticket:verified');
    assert(sseBroadcasts.some(b => b.event === 'restoration:detected' && b.data.status === 'fully_restored'), 'SSE broadcast full restoration data');

    // ------------------------------------------------------------------------
    // TEST 4: Closing Ticket transitions
    // ------------------------------------------------------------------------
    console.log('\nTest 4: Close Ticket state transitions...');
    resetMocks();

    const test4TicketId = 't-close';
    mockTickets = [{
      id: test4TicketId,
      status: 'resolved'
    }];

    // Attempt close from "resolved" (should fail, must go through verified first)
    let closeRes = await closeTicket(test4TicketId);
    assert(closeRes.success === false, 'Cannot close ticket directly from resolved status');
    assert(closeRes.status === 400, 'Returns HTTP 400 Bad Request');

    // Move to verified
    mockTickets[0].status = 'verified';

    // Attempt close from verified
    closeRes = await closeTicket(test4TicketId);
    assert(closeRes.success === true, 'Successfully closed ticket from verified status');
    assert(closeRes.ticket!.status === 'closed', 'Ticket status updated to "closed"');
    assert(closeRes.ticket!.closed_at !== null, 'closed_at timestamp populated');

    console.log('\n==================================================');
    console.log('       ALL TICKET LIFECYCLE TESTS PASSED          ');
    console.log('==================================================');
    process.exit(0);

  } catch (error) {
    console.error('\nTicket tests failed:', error);
    process.exit(1);
  }
}

runTicketTests();
