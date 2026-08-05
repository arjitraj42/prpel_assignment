-- Create custom enums
CREATE TYPE telemetry_event_type AS ENUM ('heartbeat', 'power_lost', 'power_restored', 'boot');
CREATE TYPE outage_scope_type AS ENUM ('feeder', 'dt');

-- Create Feeders Table
CREATE TABLE feeders (
    feeder_id VARCHAR(50) PRIMARY KEY,
    substation_id VARCHAR(50) NOT NULL
);

-- Create Distribution Transformers Table
CREATE TABLE distribution_transformers (
    dt_id VARCHAR(50) PRIMARY KEY,
    feeder_id VARCHAR(50) NOT NULL REFERENCES feeders(feeder_id) ON DELETE CASCADE,
    lat DOUBLE PRECISION NOT NULL,
    lon DOUBLE PRECISION NOT NULL,
    capacity_kva INT NOT NULL,
    households_served INT NOT NULL
);

-- Create Poles Table
CREATE TABLE poles (
    pole_id VARCHAR(50) PRIMARY KEY,
    lat DOUBLE PRECISION NOT NULL,
    lon DOUBLE PRECISION NOT NULL,
    feeder_id VARCHAR(50) NOT NULL REFERENCES feeders(feeder_id) ON DELETE CASCADE,
    dt_id VARCHAR(50) NOT NULL REFERENCES distribution_transformers(dt_id) ON DELETE CASCADE,
    seq_on_line INT,
    parent_pole_id VARCHAR(50) REFERENCES poles(pole_id) ON DELETE SET NULL,
    ward VARCHAR(100) NOT NULL,
    pincode VARCHAR(20),
    device_id VARCHAR(100),
    has_device BOOLEAN NOT NULL DEFAULT FALSE
);

-- Create Telemetry Events Table
CREATE TABLE telemetry_events (
    id SERIAL PRIMARY KEY,
    pole_id VARCHAR(50) NOT NULL REFERENCES poles(pole_id) ON DELETE CASCADE,
    device_id VARCHAR(100),
    event telemetry_event_type NOT NULL,
    energized BOOLEAN NOT NULL,
    ts TIMESTAMPTZ NOT NULL,
    seq INT NOT NULL,
    battery_mv INT,
    rssi INT,
    fw_version VARCHAR(50),
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    is_duplicate BOOLEAN NOT NULL DEFAULT FALSE
);

-- Create Pole State Table (Tracking current state of poles/devices)
CREATE TABLE pole_state (
    pole_id VARCHAR(50) PRIMARY KEY REFERENCES poles(pole_id) ON DELETE CASCADE,
    energized BOOLEAN NOT NULL DEFAULT TRUE,
    last_seen TIMESTAMPTZ,
    last_seq INT,
    fw_version VARCHAR(50),
    is_device_dead BOOLEAN NOT NULL DEFAULT FALSE,
    suppressed_by_schedule BOOLEAN NOT NULL DEFAULT FALSE
);

-- Create Scheduled Outages Table
CREATE TABLE scheduled_outages (
    id SERIAL PRIMARY KEY,
    scope outage_scope_type NOT NULL,
    target_id VARCHAR(50) NOT NULL,
    start_time TIMESTAMPTZ NOT NULL,
    end_time TIMESTAMPTZ NOT NULL,
    reason TEXT NOT NULL
);

-- Create Ticket Status Enum
CREATE TYPE ticket_status_type AS ENUM ('detected', 'acknowledged', 'crew_assigned', 'resolved', 'verified', 'closed');

-- Create Fault Tickets Table
CREATE TABLE fault_tickets (
    id UUID PRIMARY KEY,
    fault_id UUID NOT NULL UNIQUE,
    type VARCHAR(50) NOT NULL,
    status ticket_status_type NOT NULL DEFAULT 'detected',
    upstream_pole_id VARCHAR(50),
    downstream_pole_id VARCHAR(50) NOT NULL,
    fault_lat DOUBLE PRECISION NOT NULL,
    fault_lon DOUBLE PRECISION NOT NULL,
    pincode VARCHAR(20) NOT NULL,
    affected_poles INT NOT NULL,
    affected_households INT NOT NULL,
    dt_id VARCHAR(50) NOT NULL,
    feeder_id VARCHAR(50) NOT NULL,
    confidence VARCHAR(20) NOT NULL,
    confidence_reason TEXT NOT NULL,
    topology_source VARCHAR(20) NOT NULL,
    detected_at TIMESTAMPTZ NOT NULL,
    acknowledged_at TIMESTAMPTZ,
    crew_assigned_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    verified_at TIMESTAMPTZ,
    closed_at TIMESTAMPTZ,
    assigned_crew TEXT,
    resolution_notes TEXT,
    telemetry_verified BOOLEAN NOT NULL DEFAULT FALSE,
    auto_closed BOOLEAN NOT NULL DEFAULT FALSE,
    affected_pole_ids TEXT[] NOT NULL DEFAULT '{}',
    ai_summary TEXT
);

-- Indexing for performance and lookup speed
CREATE INDEX idx_poles_dt_id ON poles(dt_id);
CREATE INDEX idx_poles_feeder_id ON poles(feeder_id);
CREATE INDEX idx_poles_device_id ON poles(device_id);
CREATE INDEX idx_telemetry_events_pole_id ON telemetry_events(pole_id);
CREATE INDEX idx_telemetry_events_ts ON telemetry_events(ts);
CREATE INDEX idx_scheduled_outages_scope_target ON scheduled_outages(scope, target_id);
CREATE INDEX idx_fault_tickets_status ON fault_tickets(status);
CREATE INDEX idx_fault_tickets_dt_id ON fault_tickets(dt_id);
CREATE INDEX idx_fault_tickets_feeder_id ON fault_tickets(feeder_id);
CREATE INDEX idx_fault_tickets_affected_poles ON fault_tickets USING gin(affected_pole_ids);

