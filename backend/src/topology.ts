import { pgPool } from './index';

export interface PoleNode {
  pole_id: string;
  lat: number;
  lon: number;
  parent_id: string | null; // null if connected directly to DT
  children_ids: string[];
  has_device: boolean;
  device_id: string | null;
}

export interface DTTopology {
  dt_id: string;
  lat: number;
  lon: number;
  feeder_id: string;
  households_served: number;
  topology_source: 'recorded' | 'inferred';
  poles: { [pole_id: string]: PoleNode };
  roots: string[]; // pole_ids connected directly to DT
}

export class TopologyResolver {
  private dtTopologies: Map<string, DTTopology> = new Map();
  private feederToDTs: Map<string, string[]> = new Map();

  async loadAllTopologies() {
    console.log('Loading all grid topologies from DB...');
    this.dtTopologies.clear();
    this.feederToDTs.clear();

    try {
      // 1. Fetch DT details
      const dtRes = await pgPool.query('SELECT dt_id, feeder_id, lat, lon, households_served FROM distribution_transformers');
      const dtMap = new Map<string, any>();
      for (const row of dtRes.rows) {
        dtMap.set(row.dt_id, row);
        
        if (!this.feederToDTs.has(row.feeder_id)) {
          this.feederToDTs.set(row.feeder_id, []);
        }
        this.feederToDTs.get(row.feeder_id)!.push(row.dt_id);
      }

      // 2. Fetch all poles
      const poleRes = await pgPool.query('SELECT pole_id, dt_id, parent_pole_id, lat, lon, has_device, device_id FROM poles');
      
      // Group poles by DT
      const polesByDT = new Map<string, any[]>();
      for (const pole of poleRes.rows) {
        if (!polesByDT.has(pole.dt_id)) {
          polesByDT.set(pole.dt_id, []);
        }
        polesByDT.get(pole.dt_id)!.push(pole);
      }

      // 3. Build topology for each DT
      for (const [dtId, dtData] of dtMap.entries()) {
        const poles = polesByDT.get(dtId) || [];
        
        // Determine if this DT has recorded topology (at least one pole has a non-null parent_pole_id)
        const hasRecordedTopology = poles.some(p => p.parent_pole_id !== null);

        const dtTopology: DTTopology = {
          dt_id: dtId,
          lat: dtData.lat,
          lon: dtData.lon,
          feeder_id: dtData.feeder_id,
          households_served: dtData.households_served,
          topology_source: hasRecordedTopology ? 'recorded' : 'inferred',
          poles: {},
          roots: []
        };

        if (hasRecordedTopology) {
          // --- Recorded Topology Route ---
          // Initialize nodes in map
          poles.forEach(p => {
            dtTopology.poles[p.pole_id] = {
              pole_id: p.pole_id,
              lat: p.lat,
              lon: p.lon,
              parent_id: p.parent_pole_id,
              children_ids: [],
              has_device: p.has_device,
              device_id: p.device_id
            };
          });

          // Link parent and child relationships
          poles.forEach(p => {
            const parentId = p.parent_pole_id;
            if (parentId) {
              const parentNode = dtTopology.poles[parentId];
              if (parentNode) {
                parentNode.children_ids.push(p.pole_id);
              } else {
                // Orphan/Faulty parent link, fallback as root
                dtTopology.roots.push(p.pole_id);
                dtTopology.poles[p.pole_id].parent_id = null;
              }
            } else {
              dtTopology.roots.push(p.pole_id);
            }
          });

        } else {
          // --- Inferred Topology Route (Nearest-Neighbor Spanning Tree) ---
          // Start with DT coordinates as the connection root (represented as index 0)
          const connectedNodes: { id: string; lat: number; lon: number; isDT: boolean }[] = [
            { id: dtId, lat: dtData.lat, lon: dtData.lon, isDT: true }
          ];

          const unconnectedPoles = poles.map(p => ({
            pole_id: p.pole_id,
            lat: p.lat,
            lon: p.lon,
            has_device: p.has_device,
            device_id: p.device_id
          }));

          // Initialize nodes
          unconnectedPoles.forEach(p => {
            dtTopology.poles[p.pole_id] = {
              pole_id: p.pole_id,
              lat: p.lat,
              lon: p.lon,
              parent_id: null,
              children_ids: [],
              has_device: p.has_device,
              device_id: p.device_id
            };
          });

          // Geometrically connect each pole to its closest already-connected node
          while (unconnectedPoles.length > 0) {
            let minDistance = Infinity;
            let bestPoleIdx = -1;
            let bestParentNode: typeof connectedNodes[number] | null = null;

            for (let i = 0; i < unconnectedPoles.length; i++) {
              const pole = unconnectedPoles[i];
              
              for (const connected of connectedNodes) {
                // Simple Euclidean distance
                const dist = Math.sqrt(
                  Math.pow(pole.lat - connected.lat, 2) + Math.pow(pole.lon - connected.lon, 2)
                );
                
                if (dist < minDistance) {
                  minDistance = dist;
                  bestPoleIdx = i;
                  bestParentNode = connected;
                }
              }
            }

            if (bestPoleIdx !== -1 && bestParentNode) {
              const [selectedPole] = unconnectedPoles.splice(bestPoleIdx, 1);
              
              if (bestParentNode.isDT) {
                // Closest to DT itself: set parent as null, meaning direct branch root
                dtTopology.roots.push(selectedPole.pole_id);
                dtTopology.poles[selectedPole.pole_id].parent_id = null;
              } else {
                // Closest is another pole
                const parentPoleId = bestParentNode.id;
                dtTopology.poles[selectedPole.pole_id].parent_id = parentPoleId;
                dtTopology.poles[parentPoleId].children_ids.push(selectedPole.pole_id);
              }

              // Record in connected nodes to allow further downstream attachments
              connectedNodes.push({
                id: selectedPole.pole_id,
                lat: selectedPole.lat,
                lon: selectedPole.lon,
                isDT: false
              });
            } else {
              break;
            }
          }
        }

        this.dtTopologies.set(dtId, dtTopology);
      }

      console.log(`Grid topology resolution complete. Cached ${this.dtTopologies.size} DT topologies.`);
    } catch (err) {
      console.error('Error resolving grid topologies:', err);
    }
  }

  getDTTopology(dtId: string): DTTopology | undefined {
    return this.dtTopologies.get(dtId);
  }

  getAllDTTopologies(): DTTopology[] {
    return Array.from(this.dtTopologies.values());
  }

  getFeederDTs(feederId: string): string[] {
    return this.feederToDTs.get(feederId) || [];
  }

  // Helper method for in-memory unit tests
  setDTTopology(dtId: string, topology: DTTopology) {
    this.dtTopologies.set(dtId, topology);
    if (!this.feederToDTs.has(topology.feeder_id)) {
      this.feederToDTs.set(topology.feeder_id, []);
    }
    if (!this.feederToDTs.get(topology.feeder_id)!.includes(dtId)) {
      this.feederToDTs.get(topology.feeder_id)!.push(dtId);
    }
  }
}

export const topologyResolver = new TopologyResolver();
