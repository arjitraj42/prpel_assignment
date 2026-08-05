'use client';

import React, { useState, useEffect } from 'react';
import dynamic from 'next/dynamic';
import { 
  AlertTriangle, 
  CheckCircle2, 
  Clock, 
  MapPin, 
  Users, 
  Settings, 
  Zap, 
  Info, 
  X,
  FileText,
  UserCheck,
  Check,
  TrendingUp,
  RefreshCw,
  AlertCircle
} from 'lucide-react';

// Dynamically load Map component on client only to bypass SSR window errors
const Map = dynamic(() => import('../components/Map'), { ssr: false });

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

interface Pole {
  pole_id: string;
  lat: number;
  lon: number;
  dt_id: string;
  has_device: boolean;
  energized: boolean;
  is_device_dead: boolean;
}

interface DT {
  dt_id: string;
  lat: number;
  lon: number;
  capacity_kva: number;
  households_served: number;
}

interface Ticket {
  id: string;
  fault_id: string;
  type: 'span' | 'dt_fault' | 'feeder_fault';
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
  confidence: 'high' | 'medium' | 'low';
  confidence_reason: string;
  topology_source: 'recorded' | 'inferred';
  detected_at: string;
  acknowledged_at: string | null;
  crew_assigned_at: string | null;
  resolved_at: string | null;
  verified_at: string | null;
  closed_at: string | null;
  assigned_crew: string | null;
  resolution_notes: string | null;
  telemetry_verified: boolean;
  auto_closed: boolean;
  affected_pole_ids: string[];
}

interface Stats {
  total_devices: number;
  active_devices: number;
  active_faults: number;
  last_telemetry: string | null;
  active_outages: number;
}

interface Outage {
  id: number;
  scope: string;
  target_id: string;
  start_time: string;
  end_time: string;
  reason: string;
}

export default function OperatorConsole() {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [gridData, setGridData] = useState<{ poles: Pole[]; dts: DT[] }>({ poles: [], dts: [] });
  const [stats, setStats] = useState<Stats>({
    total_devices: 0,
    active_devices: 0,
    active_faults: 0,
    last_telemetry: null,
    active_outages: 0
  });

  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState<boolean>(false);
  const [showOutagesModal, setShowOutagesModal] = useState<boolean>(false);
  const [outagesList, setOutagesList] = useState<Outage[]>([]);
  
  // Map manipulation states
  const [mapCenter, setMapCenter] = useState<[number, number]>([12.9716, 77.5946]);
  const [mapZoom, setMapZoom] = useState<number>(13);

  // Forms / Actions State
  const [crewName, setCrewName] = useState<string>('');
  const [resolveNotes, setResolveNotes] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);

  // Poll fallback / fetch routines
  const fetchTickets = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/tickets`);
      if (res.ok) {
        const data = await res.json();
        setTickets(data);
      }
    } catch (err) {
      console.error('Failed to fetch tickets:', err);
    }
  };

  const fetchGrid = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/grid`);
      if (res.ok) {
        const data = await res.json();
        setGridData(data);
      }
    } catch (err) {
      console.error('Failed to fetch grid coordinates:', err);
    }
  };

  const fetchStats = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/stats`);
      if (res.ok) {
        const data = await res.json();
        setStats(data);
      }
    } catch (err) {
      console.error('Failed to fetch statistics:', err);
    }
  };

  const fetchOutages = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/scheduled-outages`);
      if (res.ok) {
        const data = await res.json();
        setOutagesList(data);
      }
    } catch (err) {
      console.error('Failed to fetch scheduled outages:', err);
    }
  };

  const fetchAllData = () => {
    fetchTickets();
    fetchStats();
  };

  // 1. Initial Load
  useEffect(() => {
    fetchGrid();
    fetchOutages();
    fetchAllData();
  }, []);

  // 2. Real-time connection via Server-Sent Events (SSE) + Fallback Polling
  useEffect(() => {
    let sse: EventSource | null = null;
    let fallbackInterval: NodeJS.Timeout | null = null;

    function connectSSE() {
      console.log('[SSE] Opening stream...');
      sse = new EventSource(`${BACKEND_URL}/api/events`);

      sse.onopen = () => {
        console.log('[SSE] Connected to event stream.');
        setSseConnected(true);
        if (fallbackInterval) {
          clearInterval(fallbackInterval);
          fallbackInterval = null;
        }
      };

      sse.onerror = (err) => {
        console.warn('[SSE] Connection lost. Fallback to polling...', err);
        setSseConnected(false);
        sse?.close();

        // Retry SSE link after 3s
        setTimeout(connectSSE, 3000);

        // Fall back to HTTP polling every 10s if SSE remains disconnected
        if (!fallbackInterval) {
          fallbackInterval = setInterval(fetchAllData, 10000);
        }
      };

      sse.addEventListener('ticket:created', (e: any) => {
        try {
          const ticket: Ticket = JSON.parse(e.data);
          console.log('[SSE] New Ticket:', ticket);
          setTickets(prev => {
            if (prev.some(t => t.id === ticket.id)) return prev;
            return [ticket, ...prev];
          });
          fetchStats();
        } catch (err) {
          console.error('[SSE] Failed to parse ticket:created:', err);
        }
      });

      sse.addEventListener('ticket:updated', (e: any) => {
        try {
          const ticket: Ticket = JSON.parse(e.data);
          console.log('[SSE] Ticket Update:', ticket);
          setTickets(prev => prev.map(t => t.id === ticket.id ? ticket : t));
          fetchStats();
        } catch (err) {
          console.error('[SSE] Failed to parse ticket:updated:', err);
        }
      });

      sse.addEventListener('restoration:detected', (e: any) => {
        try {
          const data = JSON.parse(e.data);
          console.log('[SSE] Grid Restoration Event:', data);
          // Refetch tickets and stats to show verified state
          fetchTickets();
          fetchStats();
        } catch (err) {
          console.error('[SSE] Failed to parse restoration event:', err);
        }
      });
    }

    connectSSE();

    return () => {
      sse?.close();
      if (fallbackInterval) {
        clearInterval(fallbackInterval);
      }
    };
  }, []);

  // 3. Ticket Actions Handler
  const handleAcknowledge = async (id: string) => {
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/tickets/${id}/acknowledge`, {
        method: 'POST'
      });
      const data = await res.json();
      if (res.ok) {
        setTickets(prev => prev.map(t => t.id === id ? data : t));
        setSuccessMessage('Ticket Acknowledged');
      } else {
        setErrorMessage(data.error || 'Failed to acknowledge');
      }
    } catch (err) {
      setErrorMessage('Network error occurred.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleAssignCrew = async (id: string) => {
    if (!crewName.trim()) return;
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/tickets/${id}/assign-crew`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ crew_name: crewName })
      });
      const data = await res.json();
      if (res.ok) {
        setTickets(prev => prev.map(t => t.id === id ? data : t));
        setSuccessMessage(`Crew "${crewName}" successfully dispatched.`);
        setCrewName('');
      } else {
        setErrorMessage(data.error || 'Failed to assign crew.');
      }
    } catch (err) {
      setErrorMessage('Network error occurred.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleResolve = async (id: string) => {
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/tickets/${id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes: resolveNotes })
      });
      const data = await res.json();
      if (res.ok) {
        setTickets(prev => prev.map(t => t.id === id ? data : t));
        setSuccessMessage('Ticket resolved successfully.');
        setResolveNotes('');
      } else {
        setErrorMessage(data.error || 'Failed to resolve ticket.');
      }
    } catch (err) {
      setErrorMessage('Network error occurred.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleClose = async (id: string) => {
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/tickets/${id}/close`, {
        method: 'POST'
      });
      const data = await res.json();
      if (res.ok) {
        setTickets(prev => prev.map(t => t.id === id ? data : t));
        setSuccessMessage('Ticket closed and archived.');
        setSelectedTicketId(null);
      } else {
        setErrorMessage(data.error || 'Failed to close ticket.');
      }
    } catch (err) {
      setErrorMessage('Network error occurred.');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Helper selectors
  const selectedTicket = tickets.find(t => t.id === selectedTicketId);

  const focusOnFault = (ticket: Ticket) => {
    setSelectedTicketId(ticket.id);
    setMapCenter([ticket.fault_lat, ticket.fault_lon]);
    setMapZoom(16); // High zoom focus
    setErrorMessage(null);
    setSuccessMessage(null);
  };

  const getSeverityLabel = (type: string) => {
    if (type === 'feeder_fault') return 'FEEDER';
    if (type === 'dt_fault') return 'DT';
    return 'SPAN';
  };

  const getSeverityStyle = (type: string) => {
    if (type === 'feeder_fault') return 'border-rose-800 bg-rose-950/40 text-rose-400';
    if (type === 'dt_fault') return 'border-amber-800 bg-amber-950/40 text-amber-400';
    return 'border-purple-800 bg-purple-950/40 text-purple-400';
  };

  const getStatusColor = (status: string) => {
    if (status === 'detected') return 'bg-rose-500/20 text-rose-400 border border-rose-500/30';
    if (status === 'acknowledged' || status === 'crew_assigned') return 'bg-amber-500/20 text-amber-400 border border-amber-500/30';
    if (status === 'resolved') return 'bg-sky-500/20 text-sky-400 border border-sky-500/30';
    if (status === 'verified') return 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30';
    return 'bg-slate-700/50 text-slate-400 border border-slate-700/50';
  };

  const formatLocationDescription = (t: Ticket) => {
    if (t.type === 'feeder_fault') {
      return `Feeder wide outage on circuit ${t.feeder_id}`;
    }
    if (t.type === 'dt_fault') {
      return `Transformer failure at ${t.dt_id}`;
    }
    return `Span fault: ${t.upstream_pole_id || 'DT'} ➔ ${t.downstream_pole_id}`;
  };

  const getTimeAgo = (dateStr: string) => {
    const diffMs = Date.now() - new Date(dateStr).getTime();
    const minutes = Math.floor(diffMs / 60000);
    if (minutes < 1) return 'Just now';
    if (minutes === 1) return '1 minute ago';
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours === 1) return '1 hour ago';
    return `${hours}h ago`;
  };

  const getSecondsSinceLastTelemetry = () => {
    if (!stats.last_telemetry) return '--';
    const diffMs = Date.now() - new Date(stats.last_telemetry).getTime();
    return Math.max(0, Math.floor(diffMs / 1000));
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans selection:bg-cyan-500 selection:text-slate-950">
      
      {/* 1. SSE Connection Warning Banner */}
      {!sseConnected && (
        <div className="bg-rose-900 border-b border-rose-800 px-4 py-2 text-center text-xs font-semibold text-rose-100 tracking-wider flex items-center justify-center gap-2 animate-pulse">
          <AlertCircle className="w-4 h-4" />
          Live updates paused. Attempting reconnection and polling backend...
        </div>
      )}

      {/* 2. System Status Bar */}
      <header className="bg-slate-900/90 border-b border-slate-800 px-6 py-4 sticky top-0 z-50 backdrop-blur-md">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row md:items-center justify-between gap-4">
          {/* Logo Title */}
          <div className="flex items-center gap-3">
            <div className="bg-gradient-to-tr from-cyan-500 to-emerald-500 p-2 rounded-lg">
              <Zap className="w-6 h-6 text-slate-950 fill-current" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight">KSPDB Fault Monitor</h1>
              <p className="text-[10px] text-slate-400 font-mono tracking-wider">KARNATAKA POWER UTILITY OPERATOR DASHBOARD</p>
            </div>
          </div>

          {/* Quick Metrics */}
          <div className="flex flex-wrap items-center gap-3 text-xs md:text-sm">
            
            {/* Metric: Reporting Poles */}
            <div className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 flex flex-col">
              <span className="text-[10px] text-slate-400 font-medium">REPORTING DEVICES</span>
              <span className="font-bold text-slate-200">
                {stats.active_devices.toLocaleString()} <span className="text-slate-500 font-normal">/ 34,900</span>
              </span>
            </div>

            {/* Metric: Active Outages */}
            <div 
              onClick={() => setShowOutagesModal(true)}
              className="bg-slate-950 border border-slate-800 hover:border-amber-600/40 rounded-lg px-3 py-2 flex flex-col cursor-pointer transition-colors"
            >
              <span className="text-[10px] text-slate-400 font-medium flex items-center gap-1">
                SCHEDULED OUTAGES <Info className="w-3 h-3 text-slate-500" />
              </span>
              <span className="font-bold text-amber-400">{stats.active_outages} active</span>
            </div>

            {/* Metric: Active Alarms */}
            <div className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 flex flex-col">
              <span className="text-[10px] text-slate-400 font-medium">ACTIVE FAULTS</span>
              <span className={`font-bold ${stats.active_faults > 0 ? 'text-rose-400 animate-pulse' : 'text-emerald-400'}`}>
                {stats.active_faults} open
              </span>
            </div>

            {/* Metric: Telemetry Age */}
            <div className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 flex flex-col">
              <span className="text-[10px] text-slate-400 font-medium">LAST TELEMETRY</span>
              <span className="font-bold text-cyan-400 font-mono">
                {getSecondsSinceLastTelemetry()}s <span className="text-slate-500 font-normal text-xs">ago</span>
              </span>
            </div>
            
          </div>
        </div>
      </header>

      {/* 3. Main Dashboard Workspace */}
      <main className="flex-1 max-w-7xl mx-auto w-full p-4 md:p-6 grid grid-cols-1 lg:grid-cols-10 gap-6">
        
        {/* LEFT PANEL: Fault Ticket List (40% width) */}
        <section className="lg:col-span-4 flex flex-col h-[calc(100vh-180px)] min-h-[500px]">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-bold tracking-wider text-slate-400 uppercase flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping"></span>
              Active Grid Failures ({tickets.filter(t => t.status !== 'closed').length})
            </h2>
            <button 
              onClick={fetchAllData}
              className="text-xs text-slate-400 hover:text-slate-200 flex items-center gap-1 bg-slate-900 border border-slate-800 hover:bg-slate-800 px-2 py-1 rounded"
            >
              <RefreshCw className="w-3 h-3" /> Refresh
            </button>
          </div>

          <div className="flex-1 overflow-y-auto pr-2 space-y-3 custom-scrollbar">
            {tickets.length === 0 ? (
              <div className="h-48 border border-dashed border-slate-800 rounded-xl flex flex-col items-center justify-center text-slate-500 text-sm gap-2">
                <CheckCircle2 className="w-8 h-8 text-emerald-500/60" />
                Grid Healthy: No faults detected.
              </div>
            ) : (
              tickets
                .filter(t => t.status !== 'closed') // Hide archived tickets
                .map(ticket => {
                  const isSelected = selectedTicketId === ticket.id;
                  return (
                    <div
                      key={ticket.id}
                      onClick={() => focusOnFault(ticket)}
                      className={`border p-4 rounded-xl cursor-pointer transition-all ${
                        isSelected 
                          ? 'border-cyan-500 bg-slate-900/90 shadow-lg shadow-cyan-500/5 ring-1 ring-cyan-500/30' 
                          : 'border-slate-800 bg-slate-900/40 hover:bg-slate-900/60 hover:border-slate-700'
                      }`}
                    >
                      {/* Header details */}
                      <div className="flex items-start justify-between gap-2 mb-2">
                        {/* Scope/Severity badge */}
                        <span className={`px-2 py-0.5 rounded text-[10px] font-bold border uppercase tracking-wider ${getSeverityStyle(ticket.type)}`}>
                          {getSeverityLabel(ticket.type)}
                        </span>
                        
                        {/* Status badge */}
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${getStatusColor(ticket.status)}`}>
                          {ticket.status.replace('_', ' ')}
                        </span>
                      </div>

                      {/* Title description */}
                      <h3 className="font-bold text-slate-100 text-sm leading-snug mb-1">
                        {formatLocationDescription(ticket)}
                      </h3>

                      {/* Mid details */}
                      <div className="grid grid-cols-2 gap-2 text-xs text-slate-400 mt-3 border-t border-slate-800/60 pt-3">
                        <span className="flex items-center gap-1"><Users className="w-3 h-3 text-slate-500" /> {ticket.affected_households} homes</span>
                        <span className="flex items-center gap-1"><MapPin className="w-3 h-3 text-slate-500" /> Pincode {ticket.pincode}</span>
                        <span className="flex items-center gap-1"><Clock className="w-3 h-3 text-slate-500" /> {getTimeAgo(ticket.detected_at)}</span>
                        <span className={`flex items-center gap-1 font-semibold ${
                          ticket.confidence === 'low' ? 'text-amber-500' : 'text-slate-400'
                        }`}>
                          {ticket.confidence === 'low' ? '⚠ Low Conf.' : '✓ High Conf.'}
                        </span>
                      </div>
                    </div>
                  );
                })
            )}
          </div>
        </section>

        {/* RIGHT PANEL: Map / Ticket Details Workspace (60% width) */}
        <section className="lg:col-span-6 flex flex-col h-[calc(100vh-180px)] min-h-[500px] gap-4">
          
          {/* Main Map Box */}
          <div className={`${selectedTicketId ? 'h-3/5' : 'h-full'} transition-all duration-300`}>
            <Map 
              poles={gridData.poles}
              dts={gridData.dts}
              tickets={tickets}
              selectedTicketId={selectedTicketId}
              onSelectTicket={setSelectedTicketId}
              mapCenter={mapCenter}
              mapZoom={mapZoom}
            />
          </div>

          {/* Ticket Detail Box (Shows below Map if a ticket is selected) */}
          {selectedTicket && (
            <div className="h-2/5 bg-slate-900 border border-slate-800 rounded-xl flex flex-col overflow-hidden relative shadow-2xl">
              
              {/* Close detail panel button */}
              <button 
                onClick={() => { setSelectedTicketId(null); setErrorMessage(null); setSuccessMessage(null); }}
                className="absolute top-3 right-3 text-slate-500 hover:text-slate-300 p-1 hover:bg-slate-800 rounded-md transition-colors z-10"
              >
                <X className="w-4 h-4" />
              </button>

              {/* Scrollable details wrapper */}
              <div className="flex-1 overflow-y-auto p-5 custom-scrollbar text-xs md:text-sm">
                
                {/* 1. Header Information */}
                <div className="border-b border-slate-800 pb-3 mb-4 pr-6">
                  <div className="flex items-center gap-2 mb-1 flex-wrap">
                    <span className={`px-2 py-0.5 rounded text-[10px] font-bold border uppercase tracking-wider ${getSeverityStyle(selectedTicket.type)}`}>
                      {selectedTicket.type.replace('_', ' ')}
                    </span>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${getStatusColor(selectedTicket.status)}`}>
                      {selectedTicket.status.replace('_', ' ')}
                    </span>
                    {selectedTicket.confidence === 'low' && (
                      <span className="bg-amber-950 text-amber-500 border border-amber-800/40 px-2 py-0.5 rounded text-[10px] font-bold flex items-center gap-1">
                        <AlertTriangle className="w-3 h-3" /> Low Confidence
                      </span>
                    )}
                  </div>
                  <h3 className="text-base font-bold text-slate-100 mt-1">
                    {formatLocationDescription(selectedTicket)}
                  </h3>
                </div>

                {/* Status Warnings/Banner Notifications */}
                {errorMessage && (
                  <div className="mb-4 bg-rose-950/60 border border-rose-800/60 text-rose-400 p-3 rounded-lg flex items-start gap-2">
                    <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
                    <span>{errorMessage}</span>
                  </div>
                )}
                {successMessage && (
                  <div className="mb-4 bg-emerald-950/60 border border-emerald-800/60 text-emerald-400 p-3 rounded-lg flex items-start gap-2">
                    <CheckCircle2 className="w-5 h-5 flex-shrink-0 mt-0.5" />
                    <span>{successMessage}</span>
                  </div>
                )}

                {/* Auto-verification Banners */}
                {selectedTicket.status === 'verified' && (
                  <div className="mb-4 bg-emerald-950 border border-emerald-800 text-emerald-400 p-3 rounded-lg flex items-center gap-2 font-semibold">
                    <Check className="w-4 h-4 bg-emerald-500 text-slate-950 rounded-full p-0.5" />
                    ✓ Telemetry confirmed: all affected poles are live
                  </div>
                )}
                {(selectedTicket.status === 'resolved' || selectedTicket.status === 'crew_assigned') && (
                  <div className="mb-4 bg-slate-950 border border-slate-800 text-slate-400 p-3 rounded-lg flex items-center justify-between">
                    <span className="flex items-center gap-2">
                      <Clock className="w-4 h-4 text-cyan-400 animate-spin" />
                      {selectedTicket.status === 'resolved' ? 'Waiting for telemetry confirmation...' : 'Repair crew active on field.'}
                    </span>
                    <span className="text-[10px] text-slate-500 font-mono">
                      {selectedTicket.affected_pole_ids.length} poles monitored
                    </span>
                  </div>
                )}

                {/* 2. Content Details Grid */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  
                  {/* Grid details */}
                  <div className="space-y-2 border-r border-slate-800/50 pr-4">
                    <h4 className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Grid Location</h4>
                    <div className="space-y-1.5 font-mono text-slate-300">
                      <p>Transformer: <span className="text-slate-100 font-bold">{selectedTicket.dt_id}</span></p>
                      <p>Feeder Line: <span className="text-slate-100 font-bold">{selectedTicket.feeder_id}</span></p>
                      <p>Pincode: <span className="text-slate-100 font-bold">{selectedTicket.pincode}</span></p>
                      <p className="flex items-center gap-2">
                        GPS: 
                        <span className="text-slate-100 font-bold">{selectedTicket.fault_lat.toFixed(6)}, {selectedTicket.fault_lon.toFixed(6)}</span>
                        <button
                          onClick={() => {
                            navigator.clipboard.writeText(`${selectedTicket.fault_lat},${selectedTicket.fault_lon}`);
                            setSuccessMessage('Coordinates copied!');
                            setTimeout(() => setSuccessMessage(null), 2000);
                          }}
                          className="bg-slate-800 hover:bg-slate-700 text-slate-300 px-1.5 py-0.5 rounded text-[10px]"
                        >
                          Copy
                        </button>
                      </p>
                    </div>
                  </div>

                  {/* Operational impact / confidence */}
                  <div className="space-y-2">
                    <h4 className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Fault Diagnostics</h4>
                    <div className="space-y-1 text-slate-300">
                      <p>Affected Homes: <span className="text-rose-400 font-bold">{selectedTicket.affected_households} homes</span></p>
                      <p>Confidence: <span className="text-slate-100 font-semibold uppercase">{selectedTicket.confidence}</span></p>
                      <p className="text-[11px] text-slate-400 italic">
                        {selectedTicket.confidence_reason}
                      </p>
                      <p className="text-[11px] text-slate-400">
                        Topology Method: <span className="font-semibold">{selectedTicket.topology_source === 'recorded' ? 'Official wiring diagram' : 'Estimated by nearest-neighbor distance'}</span>
                      </p>
                    </div>
                  </div>

                </div>

                {/* 3. Action Workflows */}
                <div className="border-t border-slate-800 mt-4 pt-4 flex flex-col md:flex-row items-center gap-4 justify-between">
                  
                  {/* Status appropriate buttons */}
                  <div className="w-full md:w-auto">
                    {selectedTicket.status === 'detected' && (
                      <button
                        disabled={isSubmitting}
                        onClick={() => handleAcknowledge(selectedTicket.id)}
                        className="w-full md:w-auto bg-amber-500 hover:bg-amber-600 disabled:bg-slate-800 text-slate-950 font-bold py-2 px-6 rounded-lg transition-colors flex items-center justify-center gap-2"
                      >
                        <CheckCircle2 className="w-4 h-4" /> Acknowledge Outage
                      </button>
                    )}

                    {selectedTicket.status === 'acknowledged' && (
                      <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2">
                        <input
                          type="text"
                          placeholder="Enter Dispatch Crew Name (e.g. Crew Bravo)"
                          value={crewName}
                          onChange={(e) => setCrewName(e.target.value)}
                          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs w-full md:w-64 focus:outline-none focus:border-cyan-500 text-slate-100"
                        />
                        <button
                          disabled={isSubmitting || !crewName.trim()}
                          onClick={() => handleAssignCrew(selectedTicket.id)}
                          className="bg-cyan-500 hover:bg-cyan-600 disabled:bg-slate-800 text-slate-950 font-bold py-2 px-4 rounded-lg transition-colors flex items-center justify-center gap-1 whitespace-nowrap"
                        >
                          <UserCheck className="w-4 h-4" /> Dispatch Crew
                        </button>
                      </div>
                    )}

                    {selectedTicket.status === 'crew_assigned' && (
                      <div className="flex flex-col md:flex-row items-stretch md:items-center gap-2 w-full">
                        <input
                          type="text"
                          placeholder="Resolution Notes (Optional)"
                          value={resolveNotes}
                          onChange={(e) => setResolveNotes(e.target.value)}
                          className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs w-full md:w-64 focus:outline-none focus:border-cyan-500 text-slate-100"
                        />
                        <button
                          disabled={isSubmitting}
                          onClick={() => handleResolve(selectedTicket.id)}
                          className="bg-emerald-500 hover:bg-emerald-600 disabled:bg-slate-800 text-slate-950 font-bold py-2 px-4 rounded-lg transition-colors flex items-center justify-center gap-1 whitespace-nowrap"
                        >
                          <CheckCircle2 className="w-4 h-4" /> Mark Resolved
                        </button>
                      </div>
                    )}

                    {selectedTicket.status === 'resolved' && (
                      <div className="text-slate-400 text-xs flex items-center gap-1.5 bg-slate-950 px-3 py-2 rounded-lg border border-slate-800">
                        <Clock className="w-4 h-4 text-cyan-400 animate-spin" />
                        Outage resolved. System will automatically verify when telemetry sensors report live power.
                      </div>
                    )}

                    {selectedTicket.status === 'verified' && (
                      <button
                        disabled={isSubmitting}
                        onClick={() => handleClose(selectedTicket.id)}
                        className="w-full md:w-auto bg-slate-700 hover:bg-slate-600 disabled:bg-slate-800 text-white font-bold py-2 px-6 rounded-lg transition-colors flex items-center justify-center gap-1"
                      >
                        <X className="w-4 h-4" /> Close Outage Ticket
                      </button>
                    )}
                  </div>

                  {/* Technical details collapse */}
                  <details className="w-full md:w-auto text-slate-500">
                    <summary className="cursor-pointer text-xs hover:text-slate-400 select-none text-right font-semibold">
                      Expand Technical Details
                    </summary>
                    <div className="mt-2 bg-slate-950 p-3 rounded-lg border border-slate-800 font-mono text-[10px] space-y-1 text-slate-400 max-w-sm">
                      <p>Ticket UUID: {selectedTicket.id}</p>
                      <p>Fault UUID: {selectedTicket.fault_id}</p>
                      <p>Poles: [{selectedTicket.affected_pole_ids.join(', ')}]</p>
                      <p>Detected At: {selectedTicket.detected_at}</p>
                      {selectedTicket.acknowledged_at && <p>Ack At: {selectedTicket.acknowledged_at}</p>}
                      {selectedTicket.crew_assigned_at && (
                        <p>Crew At: {selectedTicket.crew_assigned_at} ({selectedTicket.assigned_crew})</p>
                      )}
                      {selectedTicket.resolved_at && <p>Resolved At: {selectedTicket.resolved_at}</p>}
                    </div>
                  </details>

                </div>

              </div>

            </div>
          )}

        </section>

      </main>

      {/* 4. Scheduled Outages Modal */}
      {showOutagesModal && (
        <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center z-[9999] p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-lg overflow-hidden shadow-2xl flex flex-col">
            
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
              <div className="flex items-center gap-2">
                <Clock className="w-5 h-5 text-amber-500" />
                <h3 className="text-base font-bold text-slate-100">Scheduled Outages Schedule</h3>
              </div>
              <button 
                onClick={() => setShowOutagesModal(false)}
                className="text-slate-500 hover:text-slate-300 p-1 hover:bg-slate-800 rounded-md transition-colors"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Outage Items */}
            <div className="p-6 overflow-y-auto space-y-4 max-h-[400px] custom-scrollbar text-xs md:text-sm">
              {outagesList.map((outage) => {
                const start = new Date(outage.start_time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
                const end = new Date(outage.end_time).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
                const isCurrent = new Date(outage.start_time) <= new Date() && new Date(outage.end_time) >= new Date();

                return (
                  <div key={outage.id} className={`border p-4 rounded-xl ${
                    isCurrent ? 'border-amber-500/40 bg-amber-500/5' : 'border-slate-800 bg-slate-950/50'
                  }`}>
                    <div className="flex items-center justify-between gap-2 mb-1.5">
                      <span className="font-bold text-slate-200 uppercase">{outage.scope}: {outage.target_id}</span>
                      {isCurrent && (
                        <span className="bg-amber-500/20 border border-amber-500/30 text-amber-400 text-[10px] font-bold px-2 py-0.5 rounded-full animate-pulse">
                          ACTIVE NOW
                        </span>
                      )}
                    </div>
                    <p className="text-slate-400 font-medium mb-2">{outage.reason}</p>
                    <p className="font-mono text-[11px] text-slate-500">
                      Outage window: {start} to {end} (Today)
                    </p>
                  </div>
                );
              })}
            </div>
            
          </div>
        </div>
      )}

    </div>
  );
}
