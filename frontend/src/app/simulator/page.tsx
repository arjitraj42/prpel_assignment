'use client';

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { 
  Zap, 
  Terminal, 
  Play, 
  Flame, 
  Settings, 
  ArrowLeft, 
  CheckCircle, 
  AlertTriangle, 
  Volume2,
  RefreshCw,
  Clock,
  ChevronRight,
  Info
} from 'lucide-react';

const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

interface SimLog {
  timestamp: string;
  pole_id: string;
  event: string;
  details: string;
}

interface Ticket {
  id: string;
  type: string;
  status: string;
  dt_id: string;
  feeder_id: string;
  affected_poles: number;
}

export default function SimulatorPanel() {
  const [faultType, setFaultType] = useState<'span' | 'dt_fault' | 'feeder_fault'>('span');
  const [targetId, setTargetId] = useState<string>('random');
  const [logs, setLogs] = useState<SimLog[]>([]);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  
  // Status flags
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const logsEndRef = useRef<HTMLDivElement>(null);

  // Fetch logs and current active tickets
  const fetchSimLogs = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/simulator/logs`);
      if (res.ok) {
        const data = await res.json();
        setLogs(data);
      }
    } catch (err) {
      console.error('Failed to fetch simulator logs:', err);
    }
  };

  const fetchActiveTickets = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/api/tickets`);
      if (res.ok) {
        const data = await res.json();
        setTickets(data.filter((t: Ticket) => t.status !== 'closed'));
      }
    } catch (err) {
      console.error('Failed to fetch tickets:', err);
    }
  };

  useEffect(() => {
    fetchSimLogs();
    fetchActiveTickets();

    // Poll logs and tickets every 2 seconds
    const interval = setInterval(() => {
      fetchSimLogs();
      fetchActiveTickets();
    }, 2000);

    return () => clearInterval(interval);
  }, []);

  // Auto-scroll simulator logs
  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [logs]);

  // Actions
  const handleInjectFault = async () => {
    setIsSubmitting(true);
    setStatusMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/simulator/inject-fault`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: faultType, target_id: targetId.trim() })
      });
      const data = await res.json();
      if (res.ok) {
        setStatusMessage({
          type: 'success',
          text: `Successfully injected ${faultType.toUpperCase()} on ${data.result.target}. Affected poles: ${data.result.poles_affected}`
        });
        fetchActiveTickets();
        fetchSimLogs();
      } else {
        setStatusMessage({ type: 'error', text: data.error || 'Failed to inject fault.' });
      }
    } catch (err) {
      setStatusMessage({ type: 'error', text: 'Network connection failed.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleInjectNoise = async (noiseType: 'kill_device' | 'scheduled_outage' | 'out_of_order') => {
    setIsSubmitting(true);
    setStatusMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/simulator/noise`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: noiseType })
      });
      const data = await res.json();
      if (res.ok) {
        const detailStr = 
          noiseType === 'kill_device' ? `Pole Device Killed: ${data.result.pole_id}` :
          noiseType === 'scheduled_outage' ? `Suppressed Outage on Feeder ${data.result.feeder}` :
          `Out of order Seq enqueued for pole ${data.result.pole_id}`;
        setStatusMessage({
          type: 'success',
          text: `Injected Noise: ${detailStr}`
        });
        fetchSimLogs();
      } else {
        setStatusMessage({ type: 'error', text: data.error || 'Failed to inject noise.' });
      }
    } catch (err) {
      setStatusMessage({ type: 'error', text: 'Network connection failed.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRestorePower = async () => {
    setIsSubmitting(true);
    setStatusMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/simulator/restore`, {
        method: 'POST'
      });
      const data = await res.json();
      if (res.ok && data.result.success) {
        setStatusMessage({
          type: 'success',
          text: `Power restoration events dispatched for ${data.result.poles_restored} poles. Telemetry self-healing verification initiated.`
        });
        fetchActiveTickets();
        fetchSimLogs();
      } else {
        setStatusMessage({ type: 'error', text: data.result?.message || data.error || 'Power restoration failed.' });
      }
    } catch (err) {
      setStatusMessage({ type: 'error', text: 'Network connection failed.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleStormMode = async () => {
    setIsSubmitting(true);
    setStatusMessage(null);
    try {
      const res = await fetch(`${BACKEND_URL}/api/simulator/storm-mode`, {
        method: 'POST'
      });
      const data = await res.json();
      if (res.ok) {
        setStatusMessage({
          type: 'success',
          text: `Storm Mode Active: 3 simultaneous span faults injected. Verify the 3 generated tickets.`
        });
        fetchActiveTickets();
        fetchSimLogs();
      } else {
        setStatusMessage({ type: 'error', text: data.error || 'Failed to trigger Storm Mode.' });
      }
    } catch (err) {
      setStatusMessage({ type: 'error', text: 'Network connection failed.' });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans">
      
      {/* Header bar */}
      <header className="bg-slate-900 border-b border-slate-800 px-6 py-4 sticky top-0 z-50">
        <div className="max-w-7xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Link href="/" className="hover:bg-slate-800 p-2 rounded-lg text-slate-400 hover:text-slate-200 transition-colors">
              <ArrowLeft className="w-5 h-5" />
            </Link>
            <div>
              <h1 className="text-lg font-bold tracking-tight">KSPDB Fault Ingestion Simulator</h1>
              <p className="text-[10px] text-slate-500 font-mono">SIMULATION PANEL & LIVE EVENT STREAM</p>
            </div>
          </div>
          
          <Link href="/" className="bg-cyan-500 hover:bg-cyan-600 text-slate-950 font-bold px-4 py-2 rounded-lg text-xs transition-all">
            Return to Console
          </Link>
        </div>
      </header>

      {/* Main Grid content */}
      <main className="flex-1 max-w-7xl mx-auto w-full p-4 md:p-6 grid grid-cols-1 lg:grid-cols-12 gap-6">
        
        {/* Left column: Simulator controls (5 cols) */}
        <div className="lg:col-span-5 space-y-6">
          
          {/* Section: Inject Fault */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg">
            <h2 className="text-sm font-bold text-slate-300 uppercase tracking-wider mb-4 flex items-center gap-2">
              <Zap className="w-4 h-4 text-rose-500 fill-current" /> Inject Grid Fault
            </h2>

            <div className="space-y-4 text-xs md:text-sm">
              {/* Dropdown: Fault Type */}
              <div>
                <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">Fault Severity Scale</label>
                <select
                  value={faultType}
                  onChange={(e) => setFaultType(e.target.value as any)}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-slate-200 focus:outline-none focus:border-cyan-500"
                >
                  <option value="span">Span Outage (Single wire break on DT line)</option>
                  <option value="dt_fault">Transformer Outage (DT level rollup)</option>
                  <option value="feeder_fault">Feeder Outage (Circuits substations trip)</option>
                </select>
              </div>

              {/* Input: Target ID */}
              <div>
                <label className="block text-[11px] font-bold text-slate-500 uppercase tracking-wider mb-1">Target ID (Feeder/DT ID)</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={targetId}
                    onChange={(e) => setTargetId(e.target.value)}
                    placeholder="random, DT-0012, or FEEDER-03"
                    className="flex-1 bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 focus:outline-none focus:border-cyan-500 text-slate-200 font-mono"
                  />
                  <button
                    onClick={() => setTargetId('random')}
                    className="bg-slate-800 hover:bg-slate-700 border border-slate-750 px-3 py-2 rounded-lg text-slate-300"
                  >
                    Auto-Pick
                  </button>
                </div>
                <p className="text-[10px] text-slate-500 mt-1 italic">Type &apos;random&apos; to let the simulator select a target dynamically.</p>
              </div>

              {/* Action Button */}
              <button
                disabled={isSubmitting}
                onClick={handleInjectFault}
                className="w-full bg-rose-600 hover:bg-rose-500 disabled:bg-slate-800 text-slate-950 font-bold py-2.5 px-4 rounded-lg flex items-center justify-center gap-2 transition-colors mt-2 text-white"
              >
                <Play className="w-4 h-4 fill-current" /> Inject Simulated Fault
              </button>
            </div>
          </div>

          {/* Section: Inject Noise */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg">
            <h2 className="text-sm font-bold text-slate-300 uppercase tracking-wider mb-4 flex items-center gap-2">
              <Volume2 className="w-4 h-4 text-amber-500" /> Inject Operational Noise
            </h2>

            <div className="grid grid-cols-1 gap-3 text-xs">
              <button
                disabled={isSubmitting}
                onClick={() => handleInjectNoise('kill_device')}
                className="bg-slate-950 hover:bg-slate-800 border border-slate-800 py-3 px-4 rounded-xl text-left flex items-start gap-3 transition-colors group"
              >
                <AlertTriangle className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold text-slate-200 group-hover:text-amber-400">Deplete Sensor Battery (Power ON)</span>
                  <p className="text-[10px] text-slate-500 mt-0.5">Marks a random pole device dead. Energized state remains true. Testing: self-healing dead sensor logic.</p>
                </div>
              </button>

              <button
                disabled={isSubmitting}
                onClick={() => handleInjectNoise('scheduled_outage')}
                className="bg-slate-950 hover:bg-slate-800 border border-slate-800 py-3 px-4 rounded-xl text-left flex items-start gap-3 transition-colors group"
              >
                <Clock className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold text-slate-200 group-hover:text-amber-400">Trigger Outage Maintenance Schedule</span>
                  <p className="text-[10px] text-slate-500 mt-0.5">Registers a 30-minute outage schedule for Feeder F-07-03. Testing: scheduled suppression blocks.</p>
                </div>
              </button>

              <button
                disabled={isSubmitting}
                onClick={() => handleInjectNoise('out_of_order')}
                className="bg-slate-950 hover:bg-slate-800 border border-slate-800 py-3 px-4 rounded-xl text-left flex items-start gap-3 transition-colors group"
              >
                <RefreshCw className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold text-slate-200 group-hover:text-amber-400">Send Out-of-Order Message</span>
                  <p className="text-[10px] text-slate-500 mt-0.5">Sends telemetry with old seq numbers. Testing: sequence order sorting overrides.</p>
                </div>
              </button>
            </div>
          </div>

          {/* Section: Storm Mode & Power Restoration */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg grid grid-cols-2 gap-4">
            <button
              disabled={isSubmitting}
              onClick={handleStormMode}
              className="bg-purple-950/60 hover:bg-purple-950 border border-purple-800 text-purple-300 font-bold py-4 px-4 rounded-xl flex flex-col items-center justify-center gap-2 text-center transition-colors group"
            >
              <Flame className="w-6 h-6 text-purple-400 group-hover:scale-110 transition-transform" />
              <div>
                <span className="text-xs">Trigger Storm Mode</span>
                <p className="text-[9px] font-normal text-purple-500 mt-1">Injects 3 span faults on 3 different DT lines.</p>
              </div>
            </button>

            <button
              disabled={isSubmitting || tickets.length === 0}
              onClick={handleRestorePower}
              className="bg-emerald-950/60 hover:bg-emerald-950 disabled:bg-slate-950 disabled:border-slate-800 disabled:text-slate-600 border border-emerald-800 text-emerald-300 font-bold py-4 px-4 rounded-xl flex flex-col items-center justify-center gap-2 text-center transition-colors group"
            >
              <CheckCircle className="w-6 h-6 text-emerald-400 group-hover:scale-110 transition-transform" />
              <div>
                <span className="text-xs">Restore Grid Power</span>
                <p className="text-[9px] font-normal text-emerald-600 mt-1">Sends restore events for all dark poles.</p>
              </div>
            </button>
          </div>

        </div>

        {/* Right column: Simulator Logs Stream & Resulting tickets (7 cols) */}
        <div className="lg:col-span-7 flex flex-col h-[calc(100vh-180px)] min-h-[500px] gap-6">
          
          {/* Notification status message banner */}
          {statusMessage && (
            <div className={`p-4 rounded-xl border flex items-start gap-3 ${
              statusMessage.type === 'success' ? 'bg-emerald-950 border-emerald-800 text-emerald-300' : 'bg-rose-950 border-rose-800 text-rose-300'
            }`}>
              <Info className="w-5 h-5 flex-shrink-0 mt-0.5" />
              <span className="text-xs font-semibold">{statusMessage.text}</span>
            </div>
          )}

          {/* Live Resulting Tickets */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg flex flex-col h-1/3">
            <h2 className="text-sm font-bold text-slate-300 uppercase tracking-wider mb-3 flex items-center gap-2">
              <Settings className="w-4 h-4 text-cyan-400" /> Resulting Tickets ({tickets.length})
            </h2>
            <div className="flex-1 overflow-y-auto space-y-2 text-xs custom-scrollbar">
              {tickets.length === 0 ? (
                <p className="text-slate-500 italic py-4 text-center">No active simulated tickets detected.</p>
              ) : (
                tickets.map(t => (
                  <div key={t.id} className="bg-slate-950 border border-slate-850 p-3 rounded-lg flex items-center justify-between">
                    <div>
                      <span className="font-bold text-slate-300">{t.type.toUpperCase()}: {t.dt_id === 'ALL' ? t.feeder_id : t.dt_id}</span>
                      <p className="text-[10px] text-slate-500 mt-0.5">Status: {t.status.toUpperCase()} | Affected: {t.affected_poles} poles</p>
                    </div>
                    <Link 
                      href={`/`}
                      className="text-cyan-400 hover:text-cyan-300 flex items-center gap-0.5 font-semibold text-[11px] group"
                    >
                      Focus Console <ChevronRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                    </Link>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Simulator Live Logs terminal style */}
          <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 shadow-lg flex flex-col h-2/3">
            <div className="flex items-center justify-between mb-3 border-b border-slate-800 pb-2">
              <h2 className="text-sm font-bold text-slate-300 uppercase tracking-wider flex items-center gap-2">
                <Terminal className="w-4 h-4 text-cyan-400" /> Live Ingestion Stream Log
              </h2>
              <span className="bg-cyan-500/10 border border-cyan-500/20 text-cyan-400 text-[10px] px-2 py-0.5 rounded-full font-mono">
                TELEMETRY ACTIVE
              </span>
            </div>

            <div className="flex-1 bg-slate-950 rounded-lg p-4 font-mono text-[11px] overflow-y-auto space-y-2.5 custom-scrollbar text-slate-400 border border-slate-850">
              {logs.length === 0 ? (
                <p className="text-slate-600 italic">Logs clean. Trigger simulator events above to stream telemetry feeds...</p>
              ) : (
                logs.map((log, index) => {
                  const logTime = new Date(log.timestamp).toLocaleTimeString();
                  
                  let logColor = 'text-cyan-400';
                  if (log.event === 'power_lost') logColor = 'text-rose-500';
                  if (log.event === 'power_restored') logColor = 'text-emerald-500';
                  if (log.event === 'sensor_kill' || log.event === 'silence') logColor = 'text-amber-500';
                  
                  return (
                    <div key={index} className="flex gap-3 leading-relaxed border-b border-slate-900 pb-1.5 hover:bg-slate-900/30">
                      <span className="text-slate-600 flex-shrink-0 select-none">[{logTime}]</span>
                      <span className={`${logColor} font-bold select-all flex-shrink-0`}>{log.pole_id}</span>
                      <span className="text-slate-200 select-all">{log.details}</span>
                    </div>
                  );
                })
              )}
              <div ref={logsEndRef} />
            </div>
          </div>

        </div>

      </main>

    </div>
  );
}
