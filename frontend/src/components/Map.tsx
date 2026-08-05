'use client';

import React, { useEffect } from 'react';
import { MapContainer, TileLayer, CircleMarker, Marker, Popup, useMap } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

// Fix Leaflet webpack default icon issue
const defaultIcon = L.icon({
  iconUrl: 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-shadow.png',
  iconSize: [25, 41],
  iconAnchor: [12, 41]
});
L.Marker.prototype.options.icon = defaultIcon;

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
  type: string;
  status: string;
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
}

interface MapProps {
  poles: Pole[];
  dts: DT[];
  tickets: Ticket[];
  selectedTicketId: string | null;
  onSelectTicket: (id: string) => void;
  mapCenter: [number, number];
  mapZoom: number;
}

// Controller to dynamically pan/zoom map
function MapController({ center, zoom }: { center: [number, number]; zoom: number }) {
  const map = useMap();
  useEffect(() => {
    map.setView(center, zoom);
  }, [center, zoom, map]);
  return null;
}

export default function Map({
  poles,
  dts,
  tickets,
  selectedTicketId,
  onSelectTicket,
  mapCenter,
  mapZoom
}: MapProps) {
  // Custom Square DivIcon for DTs
  const getDTIcon = (dtId: string) => {
    return L.divIcon({
      className: 'custom-dt-icon',
      html: `<div class="w-4 h-4 bg-cyan-400 border-2 border-cyan-100 shadow-md rounded-sm flex items-center justify-center text-[8px] font-bold text-slate-950">${dtId.replace('DT-', '')}</div>`,
      iconSize: [20, 20],
      iconAnchor: [10, 10]
    });
  };

  // Custom Pulsing DivIcon for Fault Locations
  const getFaultIcon = () => {
    return L.divIcon({
      className: 'custom-fault-icon',
      html: `
        <div class="relative flex items-center justify-center">
          <div class="absolute w-8 h-8 bg-red-500 rounded-full animate-ping opacity-75"></div>
          <div class="relative w-4 h-4 bg-red-600 rounded-full border-2 border-white shadow-lg"></div>
        </div>
      `,
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });
  };

  // Find active fault tickets to render as markers
  const activeTickets = tickets.filter(t => t.status !== 'closed' && t.status !== 'verified');

  return (
    <div className="w-full h-full min-h-[500px] relative rounded-xl overflow-hidden border border-slate-800 shadow-inner z-0">
      <MapContainer
        center={mapCenter}
        zoom={mapZoom}
        style={{ width: '100%', height: '100%' }}
        scrollWheelZoom={true}
      >
        <MapController center={mapCenter} zoom={mapZoom} />
        
        {/* Sleek Dark Mode Tiles */}
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>'
          url="https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png"
        />

        {/* 1. Render Utility Poles */}
        {poles.map(pole => {
          let color = '#10b981'; // Green (energized = true)
          if (!pole.energized) {
            color = '#ef4444'; // Red (energized = false)
          }
          if (!pole.has_device || pole.is_device_dead) {
            color = '#6b7280'; // Grey (no device / dead device)
          }

          return (
            <CircleMarker
              key={pole.pole_id}
              center={[pole.lat, pole.lon]}
              radius={color === '#6b7280' ? 2.5 : 4}
              fillColor={color}
              color={color === '#6b7280' ? '#4b5563' : '#ffffff'}
              weight={0.5}
              fillOpacity={0.85}
            >
              <Popup>
                <div className="text-slate-900 text-xs leading-normal">
                  <p className="font-bold border-b pb-1 mb-1">Pole: {pole.pole_id}</p>
                  <p>DT ID: {pole.dt_id}</p>
                  <p>Status: <span className={pole.energized ? 'text-emerald-600 font-semibold' : 'text-rose-600 font-semibold'}>
                    {pole.energized ? 'LIVE' : 'DARK'}
                  </span></p>
                  <p>Sensor: {pole.is_device_dead ? 'Dead Sensor' : pole.has_device ? 'Active Telemetry' : 'Unmonitored'}</p>
                </div>
              </Popup>
            </CircleMarker>
          );
        })}

        {/* 2. Render Distribution Transformers (DTs) */}
        {dts.map(dt => (
          <Marker
            key={dt.dt_id}
            position={[dt.lat, dt.lon]}
            icon={getDTIcon(dt.dt_id)}
          >
            <Popup>
              <div className="text-slate-900 text-xs">
                <p className="font-bold border-b pb-1 mb-1">Transformer: {dt.dt_id}</p>
                <p>Capacity: {dt.capacity_kva} kVA</p>
                <p>Households: {dt.households_served}</p>
              </div>
            </Popup>
          </Marker>
        ))}

        {/* 3. Render Fault Locations */}
        {activeTickets.map(ticket => (
          <Marker
            key={ticket.id}
            position={[ticket.fault_lat, ticket.fault_lon]}
            icon={getFaultIcon()}
            eventHandlers={{
              click: () => onSelectTicket(ticket.id)
            }}
          >
            <Popup>
              <div className="text-slate-900 text-xs leading-normal min-w-[160px]">
                <span className="font-semibold text-rose-600 text-xs uppercase tracking-wider block mb-1">
                  ⚠ Active {ticket.type.replace('_', ' ')}
                </span>
                <p className="font-bold">{ticket.type === 'span' ? `Span Fault: ${ticket.upstream_pole_id || 'DT'} ➔ ${ticket.downstream_pole_id}` : ticket.downstream_pole_id}</p>
                <p className="text-slate-500 mt-1">Impact: {ticket.affected_households} homes affected</p>
                <p className="text-slate-500">Pincode: {ticket.pincode}</p>
                <button
                  onClick={() => onSelectTicket(ticket.id)}
                  className="mt-2 w-full bg-slate-900 hover:bg-slate-800 text-white font-medium py-1 px-2 rounded text-[10px] text-center"
                >
                  View Details
                </button>
              </div>
            </Popup>
          </Marker>
        ))}
      </MapContainer>
    </div>
  );
}
