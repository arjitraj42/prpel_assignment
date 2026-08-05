import { Client } from 'pg';

const databaseUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres_password@localhost:5432/kspdb';
const apiUrl = process.env.API_URL || 'http://localhost:4000/api/telemetry/batch';

async function runLoadTest() {
  console.log('==================================================');
  console.log('         KSPDB INGESTION LAYER LOAD TEST          ');
  console.log('==================================================');
  
  // 1. Establish database connection for validation
  const dbClient = new Client({ connectionString: databaseUrl });
  try {
    await dbClient.connect();
  } catch (err) {
    console.error('Could not connect to PostgreSQL database:', err);
    process.exit(1);
  }

  // Get initial telemetry counts
  const initialCountRes = await dbClient.query('SELECT count(*) FROM telemetry_events');
  const initialCount = parseInt(initialCountRes.rows[0].count, 10);
  
  const initialDupCountRes = await dbClient.query('SELECT count(*) FROM telemetry_events WHERE is_duplicate = true');
  const initialDupCount = parseInt(initialDupCountRes.rows[0].count, 10);

  console.log(`[DB State] Initial events: ${initialCount} (duplicates: ${initialDupCount})`);
  
  // 2. Generate 5,000 messages (4,500 uniques, 500 duplicates)
  const totalMessages = 5000;
  const numDuplicates = 500;
  const numUniques = totalMessages - numDuplicates;
  
  const messages: any[] = [];
  // Use existing poles P-000001 to P-000100 for telemetry targets
  const poleIds = Array.from({ length: 100 }, (_, i) => `P-${(i + 1).toString().padStart(6, '0')}`);

  console.log('Generating synthetic payloads...');
  
  // Unique messages
  for (let i = 0; i < numUniques; i++) {
    const poleId = poleIds[i % poleIds.length];
    const devId = `DEV-${(i % poleIds.length + 1).toString().padStart(6, '0')}`;
    
    // Simulate some events
    let event = 'heartbeat';
    let energized = true;
    
    if (i % 20 === 0) {
      event = 'power_lost';
      energized = false;
    } else if (i % 50 === 0) {
      event = 'boot';
    }

    messages.push({
      device_id: devId,
      pole_id: poleId,
      event: event,
      energized: energized,
      ts: new Date(Date.now() - i * 1000).toISOString(),
      seq: 20000 + i,
      battery_mv: i % 100 === 0 ? 3150 : 3750, // Trigger battery warning
      rssi: i % 150 === 0 ? -108 : -72,      // Trigger poor coverage checks
      fw: '1.4.2'
    });
  }

  // Duplicate messages (same pole_id & seq as already generated ones)
  for (let i = 0; i < numDuplicates; i++) {
    const original = messages[Math.floor(Math.random() * numUniques)];
    messages.push({
      ...original,
      ts: new Date().toISOString() // new device timestamp, but duplicate identifier
    });
  }

  console.log(`Generated ${messages.length} messages (${numUniques} unique, ${numDuplicates} duplicates).`);

  // 3. Batch into chunks of 500 and execute POST
  const chunkSize = 500;
  const chunks: any[][] = [];
  for (let i = 0; i < messages.length; i += chunkSize) {
    chunks.push(messages.slice(i, i + chunkSize));
  }

  console.log(`Sending ${chunks.length} batches of ${chunkSize} messages to API...`);
  const startTime = Date.now();

  const sendRequests = chunks.map(async (chunk, index) => {
    try {
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(chunk)
      });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Batch ${index} rejected [${response.status}]: ${text}`);
      }

      return response.status;
    } catch (err: any) {
      console.error(`Error sending batch ${index}:`, err.message);
      throw err;
    }
  });

  try {
    const results = await Promise.all(sendRequests);
    const duration = Date.now() - startTime;
    console.log(`[API Response] Sent successfully in ${duration}ms (average status: ${results[0]})`);
  } catch (error) {
    console.error('Load test aborted due to transmission failure.');
    await dbClient.end();
    process.exit(1);
  }

  // 4. Wait for processing queue
  const waitSeconds = 6;
  console.log(`Waiting ${waitSeconds} seconds for Redis worker to insert and compute states...`);
  await new Promise(resolve => setTimeout(resolve, waitSeconds * 1000));

  // 5. Query results for validation
  const finalCountRes = await dbClient.query('SELECT count(*) FROM telemetry_events');
  const finalCount = parseInt(finalCountRes.rows[0].count, 10);
  
  const finalDupCountRes = await dbClient.query('SELECT count(*) FROM telemetry_events WHERE is_duplicate = true');
  const finalDupCount = parseInt(finalDupCountRes.rows[0].count, 10);

  const insertedEvents = finalCount - initialCount;
  const insertedDups = finalDupCount - initialDupCount;

  console.log('==================================================');
  console.log('              VERIFICATION REPORT                 ');
  console.log('==================================================');
  console.log(`Telemetry events processed: ${insertedEvents} / ${totalMessages}`);
  console.log(`Deduplicated events stored: ${insertedDups} / ${numDuplicates}`);

  // Query database to check if states were updated successfully
  const deadDevicesRes = await dbClient.query('SELECT count(*) FROM pole_state WHERE is_device_dead = true');
  const deadCount = parseInt(deadDevicesRes.rows[0].count, 10);
  console.log(`Poles flagged as DEAD (due to low battery/rssi): ${deadCount}`);

  if (insertedEvents === totalMessages) {
    console.log('\n>>> SUCCESS: All telemetry events were ingested and saved without data loss!');
    await dbClient.end();
    process.exit(0);
  } else {
    console.error(`\n>>> FAILURE: Missing events. Expected ${totalMessages}, got ${insertedEvents}.`);
    await dbClient.end();
    process.exit(1);
  }
}

runLoadTest().catch(err => {
  console.error('Load test runner crashed:', err);
  process.exit(1);
});
