import { Client } from 'pg';
import * as fs from 'fs';
import * as path from 'path';

// Database client configuration
const connectionString = process.env.DATABASE_URL || 'postgresql://postgres:postgres_password@localhost:5432/kspdb';

async function main() {
  console.log('Connecting to database...');
  const client = new Client({ connectionString });
  await client.connect();

  try {
    // 1. Run migrations if tables don't exist
    const checkTablesQuery = `
      SELECT count(*) 
      FROM pg_tables 
      WHERE schemaname = 'public' AND tablename IN ('feeders', 'distribution_transformers', 'poles', 'fault_tickets');
    `;
    const checkRes = await client.query(checkTablesQuery);
    const tableCount = parseInt(checkRes.rows[0].count, 10);

    if (tableCount < 4) {
      console.log('Database tables not found. Executing schema.sql...');
      const schemaPath = path.join(__dirname, 'schema.sql');
      if (fs.existsSync(schemaPath)) {
        const schemaSql = fs.readFileSync(schemaPath, 'utf8');
        await client.query(schemaSql);
        console.log('Schema created successfully.');
      } else {
        throw new Error(`schema.sql not found at ${schemaPath}`);
      }
    } else {
      console.log('Database tables exist. Skipping schema setup.');
    }

    // Always run schema migration queries to keep tables up-to-date
    await client.query('ALTER TABLE fault_tickets ADD COLUMN IF NOT EXISTS ai_summary TEXT');

    // 2. Check if data is already seeded (idempotency check)
    const countFeedersRes = await client.query('SELECT count(*) FROM feeders');
    const existingFeeders = parseInt(countFeedersRes.rows[0].count, 10);
    if (existingFeeders > 0) {
      console.log('Database already has data. Skipping seed generation.');
      return;
    }

    console.log('Starting synthetic seed data generation...');

    // Configurations
    const numSubstations = 4;
    const numFeeders = 31;
    const numDTs = 412;
    
    // Bangalore Central coordinates: 12.9716° N, 77.5946° E
    const centerLat = 12.9716;
    const centerLon = 77.5946;

    // Substations
    const substations = Array.from({ length: numSubstations }, (_, i) => ({
      substation_id: `SUB-${(i + 1).toString().padStart(2, '0')}`,
      // Scatter substations in ~2km radius
      lat: centerLat + (Math.random() - 0.5) * 0.02,
      lon: centerLon + (Math.random() - 0.5) * 0.02,
    }));

    // Feeders
    const feeders: { feeder_id: string; substation_id: string; lat: number; lon: number }[] = [];
    const feederIds = Array.from({ length: numFeeders }, (_, i) => `FEEDER-${(i + 1).toString().padStart(2, '0')}`);
    
    // Distribute feeders across substations
    feederIds.forEach((feederId, index) => {
      const sub = substations[index % numSubstations];
      // Feeder anchor point is slightly offset from substation
      const angle = (index / numFeeders) * 2 * Math.PI;
      const dist = 0.005 + Math.random() * 0.005; // 500m to 1km offset
      feeders.push({
        feeder_id: feederId,
        substation_id: sub.substation_id,
        lat: sub.lat + Math.cos(angle) * dist,
        lon: sub.lon + Math.sin(angle) * dist,
      });
    });

    // DTs
    const dts: {
      dt_id: string;
      feeder_id: string;
      lat: number;
      lon: number;
      capacity_kva: number;
      households_served: number;
    }[] = [];
    
    const dtsPerFeeder = new Array(numFeeders).fill(10); // Base of 10 DTs per feeder (310 total)
    let remainingDTs = numDTs - (numFeeders * 10);
    for (let i = 0; i < remainingDTs; i++) {
      const randomFeederIdx = Math.floor(Math.random() * numFeeders);
      dtsPerFeeder[randomFeederIdx]++;
    }

    const capacities = [25, 63, 100, 250, 500];
    let dtCounter = 1;

    feeders.forEach((feeder, fIdx) => {
      const numDTsForFeeder = dtsPerFeeder[fIdx];
      for (let d = 0; d < numDTsForFeeder; d++) {
        const dtId = `DT-${dtCounter.toString().padStart(4, '0')}`;
        dtCounter++;

        // Scatter DTs around feeder anchor
        const angle = Math.random() * 2 * Math.PI;
        const dist = 0.002 + Math.random() * 0.006; // 200m to 800m
        const lat = feeder.lat + Math.cos(angle) * dist;
        const lon = feeder.lon + Math.sin(angle) * dist;

        const capacity = capacities[Math.floor(Math.random() * capacities.length)];
        // Households served ranges from 1.5x to 2.5x kVA capacity
        const households = Math.round(capacity * (1.5 + Math.random() * 1.0));

        dts.push({
          dt_id: dtId,
          feeder_id: feeder.feeder_id,
          lat,
          lon,
          capacity_kva: capacity,
          households_served: households,
        });
      }
    });

    // Poles, Devices, State, and Telemetry Events
    const polesRows: any[][] = [];
    const poleStateRows: any[][] = [];
    const telemetryEventsRows: any[][] = [];

    let poleCounter = 1;
    let deviceCounter = 1;
    
    // Bangalore Wards (simulate some ward names and pincodes)
    const wardNames = [
      'Kempegowda Ward', 'Malleshwaram', 'Rajajinagar', 'Jayanagar', 
      'Indiranagar', 'Koramangala', 'HSR Layout', 'Whitefield', 
      'Yelahanka', 'Hebbal', 'Basavanagudi', 'BTM Layout'
    ];
    const pincodes = ['560001', '560003', '560010', '560011', '560034', '560038', '560047', '560066', '560070', '560076'];

    console.log(`Generating poles across ${dts.length} DTs...`);

    dts.forEach((dt) => {
      // 1. Determine number of poles for this DT
      // Using skewed distribution to meet: range 9-240, average ~12, total ~5000
      let numPoles = 9;
      const rand = Math.random();
      if (rand < 0.90) {
        numPoles = Math.floor(Math.random() * 3) + 9; // 9 to 11 poles (90% of DTs)
      } else if (rand < 0.98) {
        numPoles = Math.floor(Math.random() * 14) + 12; // 12 to 25 poles (8% of DTs)
      } else {
        numPoles = Math.floor(Math.random() * 215) + 26; // 26 to 240 poles (2% of DTs)
      }

      // 2. Topology status (~60% of DTs have no topology fields)
      const hasTopology = Math.random() >= 0.60;

      // 3. Number of branches
      const maxBranches = Math.min(5, Math.floor(numPoles / 2));
      const numBranches = Math.max(1, Math.floor(Math.random() * maxBranches) + 1);

      // Create temporary structural array of poles for this DT
      interface TempPole {
        pole_id: string;
        lat: number;
        lon: number;
        seq_on_line: number | null;
        parent_pole_id: string | null;
        branchIndex: number;
        tempIdx: number;
      }

      const dtPoles: TempPole[] = [];

      // Generate root poles for branches
      const branchHeadings: number[] = [];
      for (let b = 0; b < numBranches; b++) {
        const heading = (b / numBranches) * 2 * Math.PI + (Math.random() - 0.5) * 0.3;
        branchHeadings.push(heading);

        const poleId = `P-${poleCounter.toString().padStart(6, '0')}`;
        poleCounter++;

        // Root of branch is offset from DT by 30-40m
        // Latitude: 1m ≈ 1 / 111000 deg. Longitude: 1m ≈ 1 / 108000 deg
        const dist = 30 + Math.random() * 10;
        const pLat = dt.lat + (dist * Math.cos(heading)) / 111000;
        const pLon = dt.lon + (dist * Math.sin(heading)) / 108000;

        dtPoles.push({
          pole_id: poleId,
          lat: pLat,
          lon: pLon,
          seq_on_line: hasTopology ? 1 : null,
          parent_pole_id: null,
          branchIndex: b,
          tempIdx: b,
        });
      }

      // Generate remaining poles by attaching to existing ones
      for (let p = numBranches; p < numPoles; p++) {
        const poleId = `P-${poleCounter.toString().padStart(6, '0')}`;
        poleCounter++;

        // Decide whether to extend a branch tail (linear) or fork (branching)
        const isExtension = Math.random() < 0.8;
        let parentIdx = 0;

        if (isExtension) {
          // Find the pole in the same branch that has the highest seq_on_line (the tail)
          const branchIdx = Math.floor(Math.random() * numBranches);
          const branchPoles = dtPoles.filter(x => x.branchIndex === branchIdx);
          if (branchPoles.length > 0) {
            // Sort by temp index or sequence to find tail
            branchPoles.sort((a, b) => (a.seq_on_line || 0) - (b.seq_on_line || 0));
            parentIdx = branchPoles[branchPoles.length - 1].tempIdx;
          } else {
            parentIdx = Math.floor(Math.random() * dtPoles.length);
          }
        } else {
          // Fork from a random existing pole
          parentIdx = Math.floor(Math.random() * dtPoles.length);
        }

        const parentPole = dtPoles[parentIdx];
        const heading = branchHeadings[parentPole.branchIndex] + (Math.random() - 0.5) * 0.4; // follow path with noise

        // Offset from parent by 20-30m
        const dist = 20 + Math.random() * 10;
        const pLat = parentPole.lat + (dist * Math.cos(heading)) / 111000;
        const pLon = parentPole.lon + (dist * Math.sin(heading)) / 108000;

        const parentSeq = parentPole.seq_on_line;
        const seqOnLine = (hasTopology && parentSeq !== null) ? parentSeq + 1 : null;
        const parentPoleId = hasTopology ? parentPole.pole_id : null;

        dtPoles.push({
          pole_id: poleId,
          lat: pLat,
          lon: pLon,
          seq_on_line: seqOnLine,
          parent_pole_id: parentPoleId,
          branchIndex: parentPole.branchIndex,
          tempIdx: p,
        });
      }

      // Convert temporary poles to DB rows and add devices + states + telemetry
      const ward = wardNames[Math.floor(Math.random() * wardNames.length)];
      const pincode = pincodes[Math.floor(Math.random() * pincodes.length)];

      dtPoles.forEach((p) => {
        // ~9% of poles have no device
        const hasDevice = Math.random() >= 0.09;
        let deviceId: string | null = null;
        let fwVersion: string | null = null;
        let isDeviceDead = false;

        if (hasDevice) {
          deviceId = `DEV-${deviceCounter.toString().padStart(6, '0')}`;
          deviceCounter++;

          // ~8% of devices on firmware 1.2.x
          const isFwOld = Math.random() < 0.08;
          if (isFwOld) {
            fwVersion = `1.2.${Math.floor(Math.random() * 10)}`;
          } else {
            const newerFws = ['1.3.0', '1.3.2', '1.4.1', '2.0.1'];
            fwVersion = newerFws[Math.floor(Math.random() * newerFws.length)];
          }

          // ~4% of devices marked is_device_dead = true
          isDeviceDead = Math.random() < 0.04;
        }

        // Add to poles data
        polesRows.push([
          p.pole_id,
          p.lat,
          p.lon,
          dt.feeder_id,
          dt.dt_id,
          p.seq_on_line,
          p.parent_pole_id,
          ward,
          pincode,
          deviceId,
          hasDevice
        ]);

        // Add to pole_state data
        const energized = !isDeviceDead && (Math.random() > 0.02); // 2% current failure rate for live devices
        const lastSeen = hasDevice ? new Date(Date.now() - Math.floor(Math.random() * 24 * 60 * 60 * 1000)) : null;
        const lastSeq = hasDevice ? Math.floor(Math.random() * 5000) + 100 : null;

        poleStateRows.push([
          p.pole_id,
          energized,
          lastSeen,
          lastSeq,
          fwVersion,
          isDeviceDead,
          false // suppressed_by_schedule
        ]);

        // Add telemetry events for devices
        if (hasDevice && lastSeen) {
          // Generate 1 boot event and 1 heartbeat event per active device
          const bootTime = new Date(lastSeen.getTime() - 2 * 60 * 60 * 1000);
          const battery = 3600 + Math.floor(Math.random() * 600); // 3600mV - 4200mV
          const rssi = -85 + Math.floor(Math.random() * 35); // -85dBm to -50dBm

          // Boot event
          telemetryEventsRows.push([
            p.pole_id,
            deviceId,
            'boot',
            true, // booted up energized
            bootTime,
            1, // seq 1
            battery,
            rssi,
            fwVersion,
            new Date(bootTime.getTime() + 2000), // received slightly later
            false // is_duplicate
          ]);

          // Heartbeat event
          telemetryEventsRows.push([
            p.pole_id,
            deviceId,
            'heartbeat',
            energized,
            lastSeen,
            lastSeq,
            Math.max(3500, battery - 50), // slightly drained
            rssi + (Math.floor(Math.random() * 5) - 2),
            fwVersion,
            new Date(lastSeen.getTime() + 1500),
            false
          ]);
        }
      });
    });

    // Generate Scheduled Outages
    const outagesRows: any[][] = [];
    const outageReasons = [
      'Grid maintenance & transformer oil filtration',
      'HT Line tree trimming and branch cutting',
      'Replacement of damaged 11kV insulators',
      'Re-conductoring work under sub-station capacity expansion',
      'Emergency maintenance on feeder breaker'
    ];

    for (let o = 1; o <= 10; o++) {
      const scope = Math.random() > 0.5 ? 'feeder' : 'dt';
      let targetId = '';
      if (scope === 'feeder') {
        const randomFeeder = feeders[Math.floor(Math.random() * feeders.length)];
        targetId = randomFeeder.feeder_id;
      } else {
        const randomDT = dts[Math.floor(Math.random() * dts.length)];
        targetId = randomDT.dt_id;
      }

      const startTime = new Date(Date.now() + Math.floor(Math.random() * 7 * 24 * 60 * 60 * 1000)); // random within 7 days
      const durationHours = 1 + Math.floor(Math.random() * 4); // 1 to 4 hours
      const endTime = new Date(startTime.getTime() + durationHours * 60 * 60 * 1000);
      const reason = outageReasons[Math.floor(Math.random() * outageReasons.length)];

      outagesRows.push([
        scope,
        targetId,
        startTime,
        endTime,
        reason
      ]);
    }

    // 4. Perform batch inserts
    console.log('Inserting feeders...');
    const feederData = feeders.map(f => [f.feeder_id, f.substation_id]);
    await batchInsert(client, 'feeders', ['feeder_id', 'substation_id'], feederData);

    console.log('Inserting distribution transformers...');
    const dtData = dts.map(d => [d.dt_id, d.feeder_id, d.lat, d.lon, d.capacity_kva, d.households_served]);
    await batchInsert(client, 'distribution_transformers', ['dt_id', 'feeder_id', 'lat', 'lon', 'capacity_kva', 'households_served'], dtData);

    console.log(`Inserting ${polesRows.length} poles...`);
    await batchInsert(client, 'poles', [
      'pole_id', 'lat', 'lon', 'feeder_id', 'dt_id', 
      'seq_on_line', 'parent_pole_id', 'ward', 'pincode', 
      'device_id', 'has_device'
    ], polesRows);

    console.log('Inserting pole states...');
    await batchInsert(client, 'pole_state', [
      'pole_id', 'energized', 'last_seen', 'last_seq', 'fw_version', 'is_device_dead', 'suppressed_by_schedule'
    ], poleStateRows);

    console.log(`Inserting ${telemetryEventsRows.length} telemetry events...`);
    await batchInsert(client, 'telemetry_events', [
      'pole_id', 'device_id', 'event', 'energized', 'ts', 'seq', 
      'battery_mv', 'rssi', 'fw_version', 'received_at', 'is_duplicate'
    ], telemetryEventsRows);

    console.log('Inserting scheduled outages...');
    await batchInsert(client, 'scheduled_outages', [
      'scope', 'target_id', 'start_time', 'end_time', 'reason'
    ], outagesRows);

    console.log('Database seeding completed successfully!');
    
    // Quick validation summary
    console.log('--- SEED SUMMARY ---');
    console.log(`Substations: ${substations.length}`);
    console.log(`Feeders: ${feeders.length}`);
    console.log(`DTs: ${dts.length}`);
    console.log(`Poles generated: ${polesRows.length}`);
    const noDeviceCount = polesRows.filter(p => !p[10]).length;
    console.log(`Poles without device: ${noDeviceCount} (${((noDeviceCount / polesRows.length) * 100).toFixed(2)}%)`);
    const deadDeviceCount = poleStateRows.filter(p => p[5]).length;
    const deviceCount = polesRows.filter(p => p[10]).length;
    console.log(`Dead devices: ${deadDeviceCount} (${((deadDeviceCount / deviceCount) * 100).toFixed(2)}% of devices)`);
    const oldFwCount = poleStateRows.filter(p => p[4] && p[4].startsWith('1.2.')).length;
    console.log(`Devices on FW 1.2.x: ${oldFwCount} (${((oldFwCount / deviceCount) * 100).toFixed(2)}% of devices)`);
    const nullParentCount = polesRows.filter(p => p[6] === null).length;
    console.log(`Poles with null parent_pole_id: ${nullParentCount} (${((nullParentCount / polesRows.length) * 100).toFixed(2)}%)`);

  } catch (error) {
    console.error('Error during database seeding:', error);
    process.exit(1);
  } finally {
    await client.end();
  }
}

// Helper to batch insert records to prevent parameters overload
async function batchInsert(client: Client, table: string, columns: string[], rows: any[][]) {
  if (rows.length === 0) return;
  const colNames = columns.join(', ');
  const batchSize = 200; // Keep batch size safe for pg query size

  for (let i = 0; i < rows.length; i += batchSize) {
    const chunk = rows.slice(i, i + batchSize);
    const valuePlaceholders: string[] = [];
    const flatValues: any[] = [];
    
    let paramIndex = 1;
    for (const row of chunk) {
      const placeholders = row.map(() => `$${paramIndex++}`);
      valuePlaceholders.push(`(${placeholders.join(', ')})`);
      flatValues.push(...row);
    }
    
    const query = `INSERT INTO ${table} (${colNames}) VALUES ${valuePlaceholders.join(', ')}`;
    await client.query(query, flatValues);
  }
}

main();
