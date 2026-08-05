import { pgPool, redisClient } from './index';
import { topologyResolver, DTTopology } from './topology';
import { localizeFaultsForDT, PoleStateMap, FaultTicket } from './fault-engine';

// Mock containers
let publishedTickets: FaultTicket[] = [];
let dbQueries: { text: string; params: any[] }[] = [];

// Intercept Redis Publish calls
(redisClient as any).publish = async (channel: string, message: string) => {
  if (channel === 'fault:detected') {
    publishedTickets.push(JSON.parse(message));
  }
  return 1;
};

// Intercept PG Client calls
(pgPool as any).query = async (text: string, params?: any[]) => {
  dbQueries.push({ text, params: params || [] });
  return { rows: [] } as any;
};

// Reset mocks before each test
function resetMocks() {
  publishedTickets = [];
  dbQueries = [];
}

// Custom simple assertion helper
function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`  [\u001b[31mFAIL\u001b[0m] ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  console.log(`  [\u001b[32mPASS\u001b[0m] ${message}`);
}

async function runTests() {
  console.log('==================================================');
  console.log('         KSPDB FAULT MONITOR UNIT TESTS           ');
  console.log('==================================================');

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Span fault in a known 10-pole linear topology
    // ------------------------------------------------------------------------
    console.log('\nTest 1: Linear 10-pole span fault localization...');
    resetMocks();

    const dt1Topology: DTTopology = {
      dt_id: 'DT-01',
      lat: 12.9700,
      lon: 77.5900,
      feeder_id: 'FEEDER-01',
      households_served: 200,
      topology_source: 'recorded',
      poles: {},
      roots: ['P-1']
    };

    // Construct 10-pole linear tree: P-1 -> P-2 -> ... -> P-10
    for (let i = 1; i <= 10; i++) {
      dt1Topology.poles[`P-${i}`] = {
        pole_id: `P-${i}`,
        lat: 12.9700 + i * 0.0002,
        lon: 77.5900 + i * 0.0002,
        parent_id: i === 1 ? null : `P-${i - 1}`,
        children_ids: i === 10 ? [] : [`P-${i + 1}`],
        has_device: true,
        device_id: `DEV-${i}`
      };
    }

    // Set state: P-1 to P-5 are live (energized = true), P-6 to P-10 are dark (energized = false)
    const test1States: PoleStateMap = {};
    for (let i = 1; i <= 10; i++) {
      test1States[`P-${i}`] = {
        pole_id: `P-${i}`,
        energized: i <= 5,
        is_device_dead: false,
        suppressed_by_schedule: false
      };
    }

    const poleInfoMap = new Map<string, any>();
    for (let i = 1; i <= 10; i++) {
      poleInfoMap.set(`P-${i}`, { dt_id: 'DT-01', feeder_id: 'FEEDER-01', pincode: '560001' });
    }

    await localizeFaultsForDT(dt1Topology, test1States, poleInfoMap);

    assert(publishedTickets.length === 1, 'Exactly 1 fault ticket published');
    const ticket1 = publishedTickets[0];
    assert(ticket1.type === 'span', 'Fault type is "span"');
    assert(ticket1.upstream_pole_id === 'P-5', 'Upstream pole is P-5');
    assert(ticket1.downstream_pole_id === 'P-6', 'Downstream pole is P-6');
    assert(ticket1.confidence === 'high', 'Confidence is high (recorded topology)');
    assert(ticket1.affected_poles === 5, 'Affected poles count is 5 (P-6 to P-10)');
    assert(ticket1.affected_households === 100, 'Affected households calculated correctly (100 households, 5/10 poles)');

    // ------------------------------------------------------------------------
    // TEST 2: DT fault (all poles dark)
    // ------------------------------------------------------------------------
    console.log('\nTest 2: DT fault rollup (all poles dark)...');
    resetMocks();

    // Set state: All 10 poles dark
    const test2States: PoleStateMap = {};
    for (let i = 1; i <= 10; i++) {
      test2States[`P-${i}`] = {
        pole_id: `P-${i}`,
        energized: false,
        is_device_dead: false,
        suppressed_by_schedule: false
      };
    }

    await localizeFaultsForDT(dt1Topology, test2States, poleInfoMap);

    assert(publishedTickets.length === 1, 'Exactly 1 fault ticket published');
    const ticket2 = publishedTickets[0];
    assert(ticket2.type === 'dt_fault', 'Fault type is "dt_fault"');
    assert(ticket2.upstream_pole_id === null, 'Upstream pole is null for DT fault');
    assert(ticket2.downstream_pole_id === 'All poles under DT DT-01', 'Downstream mapping shows DT scale');
    assert(ticket2.affected_poles === 10, 'All 10 poles affected');
    assert(ticket2.affected_households === 200, 'All households under DT affected (200 households)');

    // ------------------------------------------------------------------------
    // TEST 3: Dead sensor (one dark pole, children live)
    // ------------------------------------------------------------------------
    console.log('\nTest 3: Dead sensor isolation (P-3 dark, children live)...');
    resetMocks();

    // Set state: All live, except P-3 is dark
    const test3States: PoleStateMap = {};
    for (let i = 1; i <= 10; i++) {
      test3States[`P-${i}`] = {
        pole_id: `P-${i}`,
        energized: i !== 3,
        is_device_dead: false,
        suppressed_by_schedule: false
      };
    }

    await localizeFaultsForDT(dt1Topology, test3States, poleInfoMap);

    assert(publishedTickets.length === 0, 'No fault tickets published for dead sensor');
    // Check if database query was executed to mark P-3 as dead
    const updateQuery = dbQueries.find(q => q.text.includes('UPDATE pole_state') && q.text.includes('is_device_dead = true'));
    assert(!!updateQuery, 'Database state updated to mark sensor dead');
    assert(updateQuery?.params[0] === 'P-3', 'P-3 was target of the update');

    // ------------------------------------------------------------------------
    // TEST 4: Two simultaneous span faults on different DTs
    // ------------------------------------------------------------------------
    console.log('\nTest 4: Two simultaneous span faults on different DTs...');
    resetMocks();

    const dt2Topology: DTTopology = {
      dt_id: 'DT-02',
      lat: 12.9800,
      lon: 77.6000,
      feeder_id: 'FEEDER-02',
      households_served: 150,
      topology_source: 'recorded',
      poles: {},
      roots: ['Q-1']
    };

    // Construct linear tree Q-1 to Q-5
    for (let i = 1; i <= 5; i++) {
      dt2Topology.poles[`Q-${i}`] = {
        pole_id: `Q-${i}`,
        lat: 12.9800 + i * 0.0002,
        lon: 77.6000 + i * 0.0002,
        parent_id: i === 1 ? null : `Q-${i - 1}`,
        children_ids: i === 5 ? [] : [`Q-${i + 1}`],
        has_device: true,
        device_id: `DEV-Q-${i}`
      };
    }

    const test4States: PoleStateMap = {};
    // DT1 fault at P-4 (P-1 to P-3 live, P-4 to P-10 dark)
    for (let i = 1; i <= 10; i++) {
      test4States[`P-${i}`] = {
        pole_id: `P-${i}`,
        energized: i <= 3,
        is_device_dead: false,
        suppressed_by_schedule: false
      };
    }
    // DT2 fault at Q-4 (Q-1 to Q-3 live, Q-4 to Q-5 dark)
    for (let i = 1; i <= 5; i++) {
      test4States[`Q-${i}`] = {
        pole_id: `Q-${i}`,
        energized: i <= 3,
        is_device_dead: false,
        suppressed_by_schedule: false
      };
    }

    const poleInfoMap4 = new Map<string, any>();
    for (let i = 1; i <= 10; i++) {
      poleInfoMap4.set(`P-${i}`, { dt_id: 'DT-01', feeder_id: 'FEEDER-01', pincode: '560001' });
    }
    for (let i = 1; i <= 5; i++) {
      poleInfoMap4.set(`Q-${i}`, { dt_id: 'DT-02', feeder_id: 'FEEDER-02', pincode: '560002' });
    }

    await localizeFaultsForDT(dt1Topology, test4States, poleInfoMap4);
    await localizeFaultsForDT(dt2Topology, test4States, poleInfoMap4);

    assert(publishedTickets.length === 2, 'Exactly 2 separate fault tickets published');
    
    const t1 = publishedTickets.find(t => t.dt_id === 'DT-01');
    assert(t1?.upstream_pole_id === 'P-3' && t1?.downstream_pole_id === 'P-4', 'DT-01 has span fault P-3 -> P-4');

    const t2 = publishedTickets.find(t => t.dt_id === 'DT-02');
    assert(t2?.upstream_pole_id === 'Q-3' && t2?.downstream_pole_id === 'Q-4', 'DT-02 has span fault Q-3 -> Q-4');

    // ------------------------------------------------------------------------
    // TEST 5: Inferred topology nearest-neighbor tree range detection
    // ------------------------------------------------------------------------
    console.log('\nTest 5: Inferred topology (nearest-neighbor spanning tree) checks...');
    resetMocks();

    // Create coordinates that simulate 8 linear poles spaced ~22 meters apart
    const mockPolesQuery = {
      rows: [
        { pole_id: 'I-1', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9702, lon: 77.5900, has_device: true, device_id: 'DEV-I1' },
        { pole_id: 'I-2', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9704, lon: 77.5900, has_device: true, device_id: 'DEV-I2' },
        { pole_id: 'I-3', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9706, lon: 77.5900, has_device: true, device_id: 'DEV-I3' },
        { pole_id: 'I-4', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9708, lon: 77.5900, has_device: true, device_id: 'DEV-I4' },
        { pole_id: 'I-5', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9710, lon: 77.5900, has_device: true, device_id: 'DEV-I5' },
        { pole_id: 'I-6', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9712, lon: 77.5900, has_device: true, device_id: 'DEV-I6' },
        { pole_id: 'I-7', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9714, lon: 77.5900, has_device: true, device_id: 'DEV-I7' },
        { pole_id: 'I-8', dt_id: 'DT-03', parent_pole_id: null, lat: 12.9716, lon: 77.5900, has_device: true, device_id: 'DEV-I8' }
      ]
    };

    const mockDTsQuery = {
      rows: [
        { dt_id: 'DT-03', feeder_id: 'FEEDER-03', lat: 12.9700, lon: 77.5900, households_served: 80 }
      ]
    };

    // Intercept database query to feed test data to topology resolver
    (pgPool as any).query = async (text: string) => {
      if (text.includes('distribution_transformers')) {
        return mockDTsQuery as any;
      }
      return mockPolesQuery as any;
    };

    // Load and build topology
    await topologyResolver.loadAllTopologies();
    const resolvedTopo = topologyResolver.getDTTopology('DT-03');

    assert(!!resolvedTopo, 'Inferred DT-03 topology constructed');
    assert(!!(resolvedTopo && resolvedTopo.topology_source === 'inferred'), 'Topology source marked as "inferred"');
    
    // Verify tree connections
    // Closest unconnected to DT (12.9700, 77.5900) should be I-1 (12.9702) -> direct root
    assert(!!(resolvedTopo && resolvedTopo.roots.includes('I-1')), 'I-1 connects directly to DT (root)');
    assert(!!(resolvedTopo && resolvedTopo.poles['I-2'] && resolvedTopo.poles['I-2'].parent_id === 'I-1'), 'I-2 connects to I-1');
    assert(!!(resolvedTopo && resolvedTopo.poles['I-8'] && resolvedTopo.poles['I-8'].parent_id === 'I-7'), 'I-8 connects to I-7');

    // Inject fault at I-5 (I-1 to I-4 live, I-5 to I-8 dark)
    const test5States: PoleStateMap = {};
    for (let i = 1; i <= 8; i++) {
      test5States[`I-${i}`] = {
        pole_id: `I-${i}`,
        energized: i <= 4,
        is_device_dead: false,
        suppressed_by_schedule: false
      };
    }

    const poleInfoMap5 = new Map<string, any>();
    for (let i = 1; i <= 8; i++) {
      poleInfoMap5.set(`I-${i}`, { dt_id: 'DT-03', feeder_id: 'FEEDER-03', pincode: '560003' });
    }

    if (resolvedTopo) {
      await localizeFaultsForDT(resolvedTopo, test5States, poleInfoMap5);
    }

    assert(publishedTickets.length === 1, 'Exactly 1 fault ticket published');
    const ticket5 = publishedTickets[0];
    assert(ticket5.type === 'span', 'Fault is span fault');
    assert(ticket5.upstream_pole_id === 'I-4', 'Upstream detected is I-4');
    assert(ticket5.downstream_pole_id === 'I-5', 'Downstream detected is I-5');
    assert(ticket5.confidence === 'low', 'Confidence score is "low" due to inferred topology');
    assert(ticket5.confidence_reason === 'Topology is inferred.', 'Inferred topology score reason matches');

    console.log('\n==================================================');
    console.log('         ALL UNIT TESTS PASSED SUCCESSFULLY       ');
    console.log('==================================================');
    process.exit(0);

  } catch (error) {
    console.error('\nTest execution failed:', error);
    process.exit(1);
  }
}

runTests();
