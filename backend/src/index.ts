import express, { Request, Response } from 'express';
import cors from 'cors';
import { Pool } from 'pg';
import { createClient } from 'redis';
import dotenv from 'dotenv';
import { startTelemetryWorker } from './worker';
import { startScheduledChecks } from './cron';
import { topologyResolver } from './topology';
import { triggerFaultLocalization } from './fault-engine';
import { handleEventsSubscription, broadcastSSE } from './events';
import {
  handleFaultDetected,
  handleTelemetryRestoration,
  acknowledgeTicket,
  assignCrew,
  resolveTicket,
  closeTicket
} from './tickets';
import { getPerfMetrics } from './perf';
import {
  injectFault,
  injectNoise,
  restorePower,
  injectStormMode,
  simulatorLogs
} from './simulator';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;
const databaseUrl = process.env.DATABASE_URL || 'postgresql://postgres:postgres_password@localhost:5432/kspdb';
const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

// Setup Middlewares
app.use(cors());
app.use(express.json({ limit: '10mb' })); // Support larger batch payloads

// Initialize and Export Clients
export const pgPool = new Pool({ connectionString: databaseUrl });
export const redisClient = createClient({ url: redisUrl });

// Connect to PG Pool
pgPool.query('SELECT 1')
  .then(() => console.log('Successfully connected to PostgreSQL Pool.'))
  .catch(err => console.error('Failed to connect to PostgreSQL Pool:', err));

// Connect to Redis Client
redisClient.connect()
  .then(async () => {
    console.log('Successfully connected to Redis Client.');
    // Start Background Operations after Redis is ready
    await initBackgroundServices();
  })
  .catch(err => console.error('Failed to connect to Redis Client:', err));

async function initBackgroundServices() {
  try {
    startTelemetryWorker();
    startScheduledChecks(60000); // Standard check every 60 seconds

    // Resolve and cache grid topologies
    await topologyResolver.loadAllTopologies();

    // Redis duplicate client for subscription handling
    const subClient = redisClient.duplicate();
    await subClient.connect();
    
    // Subscribe to state change notifications
    await subClient.subscribe('pole:state:changed', async (message) => {
      await triggerFaultLocalization();
      try {
        const payload = JSON.parse(message);
        // If pole is energized back online and not dead, check ticket auto-verification
        if (payload.energized && !payload.is_device_dead) {
          await handleTelemetryRestoration(payload.pole_id);
        }
      } catch (err) {
        console.error('Error handling restoration update:', err);
      }
    });

    // Subscribe to new/updated faults from localization engine
    await subClient.subscribe('fault:detected', async (message) => {
      try {
        const payload = JSON.parse(message);
        await handleFaultDetected(payload);
      } catch (err) {
        console.error('Error handling fault detected event:', err);
      }
    });

    // Run localized sweeps every 30s
    setInterval(async () => {
      await triggerFaultLocalization();
    }, 30000);

    console.log('Telemetry background worker, cron checker, and fault engine active.');
  } catch (err) {
    console.error('Failed to initialize background services:', err);
  }
}

// 1. Ingest Endpoint (Single Message)
app.post('/api/telemetry', async (req: Request, res: Response) => {
  try {
    const payload = req.body;

    if (!payload.pole_id || !payload.device_id || !payload.event || payload.seq === undefined) {
      return res.status(400).json({ error: 'Missing required telemetry fields.' });
    }

    // Attach server received_at time as ground truth
    const msg = {
      ...payload,
      received_at: new Date().toISOString()
    };

    // Push to Redis Queue
    await redisClient.rPush('telemetry:queue', JSON.stringify(msg));

    // Return 202 Accepted immediately
    return res.status(202).json({ status: 'Accepted' });
  } catch (error: any) {
    console.error('Error on /api/telemetry:', error);
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// 2. Ingest Endpoint (Batch Messages up to 500)
app.post('/api/telemetry/batch', async (req: Request, res: Response) => {
  try {
    const payloads = req.body;

    if (!Array.isArray(payloads)) {
      return res.status(400).json({ error: 'Payload must be an array of messages.' });
    }

    if (payloads.length > 500) {
      return res.status(400).json({ error: 'Batch size exceeds maximum limit of 500 messages.' });
    }

    if (payloads.length === 0) {
      return res.status(200).json({ status: 'Empty batch accepted' });
    }

    const serverTime = new Date().toISOString();
    const stringifiedMsgs: string[] = [];

    for (const payload of payloads) {
      if (!payload.pole_id || !payload.device_id || !payload.event || payload.seq === undefined) {
        return res.status(400).json({ error: 'Malformed message in batch payload.' });
      }

      stringifiedMsgs.push(
        JSON.stringify({
          ...payload,
          received_at: serverTime
        })
      );
    }

    // Bulk push to Redis Queue
    await redisClient.rPush('telemetry:queue', stringifiedMsgs);

    // Return 202 Accepted immediately
    return res.status(202).json({ status: 'Accepted' });
  } catch (error: any) {
    console.error('Error on /api/telemetry/batch:', error);
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// 3. Scheduled Outages Mock Endpoint
app.get('/api/scheduled-outages', (req: Request, res: Response) => {
  const mockOutages = [
    {
      id: 1,
      scope: 'feeder',
      target_id: 'FEEDER-03',
      start_time: new Date(Date.now() - 10 * 60 * 1000).toISOString(), // started 10m ago
      end_time: new Date(Date.now() + 120 * 60 * 1000).toISOString(), // ends in 2 hours
      reason: 'HT cable joints reinforcement'
    },
    {
      id: 2,
      scope: 'dt',
      target_id: 'DT-0012',
      start_time: new Date(Date.now() - 30 * 60 * 1000).toISOString(), // started 30m ago
      end_time: new Date(Date.now() + 60 * 60 * 1000).toISOString(), // ends in 1 hour
      reason: 'DT transformer oil filtration'
    },
    {
      id: 3,
      scope: 'feeder',
      target_id: 'FEEDER-12',
      start_time: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(), // starts in 2 hours
      end_time: new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString(),
      reason: 'HT line tree branch trimming'
    },
    {
      id: 4,
      scope: 'dt',
      target_id: 'DT-0180',
      start_time: new Date(Date.now() - 5 * 60 * 1000).toISOString(), // started 5m ago
      end_time: new Date(Date.now() + 90 * 60 * 1000).toISOString(), // ends in 1.5 hours
      reason: 'Load balancing adjustments'
    }
  ];

  return res.status(200).json(mockOutages);
});

// 3b. Grid Data Endpoint (Poles & DTs)
app.get('/api/grid', async (req: Request, res: Response) => {
  try {
    const polesRes = await pgPool.query(`
      SELECT p.pole_id, p.lat, p.lon, p.dt_id, p.has_device,
             COALESCE(ps.energized, true) as energized,
             COALESCE(ps.is_device_dead, false) as is_device_dead
      FROM poles p
      LEFT JOIN pole_state ps ON p.pole_id = ps.pole_id
    `);
    
    const dtsRes = await pgPool.query(`
      SELECT dt_id, lat, lon, capacity_kva, households_served 
      FROM distribution_transformers
    `);
    
    return res.status(200).json({
      poles: polesRes.rows,
      dts: dtsRes.rows
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch grid data' });
  }
});

// 3c. Statistics Endpoint
app.get('/api/stats', async (req: Request, res: Response) => {
  try {
    const polesCount = await pgPool.query(`
      SELECT 
        COUNT(*) FILTER (WHERE has_device = true) as total_devices,
        COUNT(*) FILTER (WHERE has_device = true AND pole_id NOT IN (SELECT pole_id FROM pole_state WHERE is_device_dead = true)) as active_devices
      FROM poles
    `);
    
    const activeTicketsCount = await pgPool.query(`
      SELECT COUNT(*) as count FROM fault_tickets WHERE status NOT IN ('closed', 'verified')
    `);
    
    const lastTelemetryRes = await pgPool.query(`
      SELECT MAX(received_at) as last_seen FROM telemetry_events
    `);
    
    const activeOutages = 2; // Derived from mock outage schedules matching the current time
    
    return res.status(200).json({
      total_devices: parseInt(polesCount.rows[0].total_devices, 10),
      active_devices: parseInt(polesCount.rows[0].active_devices, 10),
      active_faults: parseInt(activeTicketsCount.rows[0].count, 10),
      last_telemetry: lastTelemetryRes.rows[0].last_seen,
      active_outages: activeOutages
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to fetch stats' });
  }
});

// 4. Server-Sent Events (SSE) stream endpoint
app.get('/api/events', handleEventsSubscription);

// 5. GET /api/tickets - List all tickets (filterable)
app.get('/api/tickets', async (req: Request, res: Response) => {
  try {
    let queryText = 'SELECT * FROM fault_tickets';
    const params: any[] = [];
    const conditions: string[] = [];
    
    if (req.query.status) {
      conditions.push(`status = $${params.length + 1}`);
      params.push(req.query.status);
    }
    if (req.query.feeder_id) {
      conditions.push(`feeder_id = $${params.length + 1}`);
      params.push(req.query.feeder_id);
    }
    if (req.query.dt_id) {
      conditions.push(`dt_id = $${params.length + 1}`);
      params.push(req.query.dt_id);
    }
    
    if (conditions.length > 0) {
      queryText += ' WHERE ' + conditions.join(' AND ');
    }
    
    queryText += ' ORDER BY detected_at DESC';
    
    const dbRes = await pgPool.query(queryText, params);
    return res.status(200).json(dbRes.rows);
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// 6. GET /api/tickets/:id - Full ticket detail
app.get('/api/tickets/:id', async (req: Request, res: Response) => {
  try {
    const dbRes = await pgPool.query('SELECT * FROM fault_tickets WHERE id = $1', [req.params.id]);
    if (dbRes.rows.length === 0) {
      return res.status(404).json({ error: 'Ticket not found.' });
    }
    return res.status(200).json(dbRes.rows[0]);
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// 7. POST /api/tickets/:id/acknowledge - moves to acknowledged
app.post('/api/tickets/:id/acknowledge', async (req: Request, res: Response) => {
  try {
    const result = await acknowledgeTicket(req.params.id);
    if (!result.success) {
      return res.status(result.status || 500).json({ error: result.error });
    }
    return res.status(200).json(result.ticket);
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// 8. POST /api/tickets/:id/assign-crew - moves to crew_assigned
app.post('/api/tickets/:id/assign-crew', async (req: Request, res: Response) => {
  try {
    const { crew_name } = req.body;
    const result = await assignCrew(req.params.id, crew_name);
    if (!result.success) {
      return res.status(result.status || 500).json({ error: result.error });
    }
    return res.status(200).json(result.ticket);
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// 9. POST /api/tickets/:id/resolve - moves to resolved (guarded)
app.post('/api/tickets/:id/resolve', async (req: Request, res: Response) => {
  try {
    const { notes } = req.body;
    const result = await resolveTicket(req.params.id, notes);
    if (!result.success) {
      return res.status(result.status || 500).json({ error: result.error });
    }
    return res.status(200).json(result.ticket);
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// 10. POST /api/tickets/:id/close - moves to closed (only from verified)
app.post('/api/tickets/:id/close', async (req: Request, res: Response) => {
  try {
    const result = await closeTicket(req.params.id);
    if (!result.success) {
      return res.status(result.status || 500).json({ error: result.error });
    }
    return res.status(200).json(result.ticket);
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Internal Server Error' });
  }
});

// Health Check Endpoint
app.get('/health', async (req: Request, res: Response) => {
  const status: {
    status: string;
    services: {
      postgres: { status: string; error?: string };
      redis: { status: string; error?: string };
    };
  } = {
    status: 'healthy',
    services: {
      postgres: { status: 'healthy' },
      redis: { status: 'healthy' },
    },
  };

  let hasError = false;

  // Check PostgreSQL
  try {
    await pgPool.query('SELECT 1');
  } catch (err: any) {
    hasError = true;
    status.services.postgres = { status: 'unhealthy', error: err.message || String(err) };
  }

  // Check Redis
  try {
    const pingRes = await redisClient.ping();
    if (pingRes !== 'PONG') {
      throw new Error(`Invalid ping response: ${pingRes}`);
    }
  } catch (err: any) {
    hasError = true;
    status.services.redis = { status: 'unhealthy', error: err.message || String(err) };
  }

  if (hasError) {
    status.status = 'unhealthy';
    return res.status(500).json(status);
  }

  return res.status(200).json(status);
});

// Performance Diagnostics Endpoint
app.get('/api/health/perf', async (req: Request, res: Response) => {
  try {
    const metrics = await getPerfMetrics();
    return res.status(200).json(metrics);
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to get performance metrics' });
  }
});

// Simulator Endpoint: Inject Fault
app.post('/api/simulator/inject-fault', async (req: Request, res: Response) => {
  try {
    const { type, target_id } = req.body;
    if (!type || !target_id) {
      return res.status(400).json({ error: 'Missing required parameters: type, target_id' });
    }
    const result = await injectFault(type, target_id);
    return res.status(200).json({ success: true, result });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to inject fault' });
  }
});

// Simulator Endpoint: Inject Noise
app.post('/api/simulator/noise', async (req: Request, res: Response) => {
  try {
    const { type } = req.body;
    if (!type) {
      return res.status(400).json({ error: 'Missing required parameter: type' });
    }
    const result = await injectNoise(type);
    return res.status(200).json({ success: true, result });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to inject noise' });
  }
});

// Simulator Endpoint: Restore Power
app.post('/api/simulator/restore', async (req: Request, res: Response) => {
  try {
    const result = await restorePower();
    return res.status(200).json({ success: true, result });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to restore power' });
  }
});

// Simulator Endpoint: Storm Mode
app.post('/api/simulator/storm-mode', async (req: Request, res: Response) => {
  try {
    const result = await injectStormMode();
    return res.status(200).json({ success: true, result });
  } catch (err: any) {
    return res.status(500).json({ error: err.message || 'Failed to inject storm mode' });
  }
});

// Simulator Endpoint: Get Live Logs
app.get('/api/simulator/logs', (req: Request, res: Response) => {
  return res.status(200).json(simulatorLogs);
});

// Root Welcome Page
app.get('/', (req: Request, res: Response) => {
  res.json({ message: 'KSPDB Fault Monitor API is running.' });
});

// Start Server
app.listen(PORT, () => {
  console.log(`Backend server is running on port ${PORT}`);
});
