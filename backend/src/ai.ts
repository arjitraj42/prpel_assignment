

interface TicketData {
  type: string;
  dt_id: string;
  feeder_id: string;
  affected_households: number;
  pincode: string;
  upstream_pole_id: string | null;
  downstream_pole_id: string;
  fault_lat: number;
  fault_lon: number;
}

/**
 * Generates a plain-English fault summary for non-engineer control room operators.
 * Uses Claude-3-Haiku API if ANTHROPIC_API_KEY is present, with a local template fallback.
 */
export async function generateFaultSummary(ticket: TicketData): Promise<string> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const faultTypeDesc = 
    ticket.type === 'span' ? 'span wire break' :
    ticket.type === 'dt_fault' ? 'distribution transformer failure' :
    'HT feeder circuit line trip';

  const defaultSummary = `A ${faultTypeDesc} has occurred on the line serving DT ${ticket.dt_id}. Approximately ${ticket.affected_households} households in PIN ${ticket.pincode} are without power. Repair crew should proceed to coordinates ${ticket.fault_lat.toFixed(4)}°N, ${ticket.fault_lon.toFixed(4)}°E.`;

  if (!apiKey) {
    console.log('[AI] ANTHROPIC_API_KEY is not defined. Falling back to local template summary.');
    return defaultSummary;
  }

  try {
    console.log('[AI] Requesting fault summary from Claude API...');
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        model: 'claude-3-haiku-20240307',
        max_tokens: 150,
        messages: [
          {
            role: 'user',
            content: `Write a brief, plain-English summary (max 3 sentences) for a control room operator detailing a grid fault. Use these details:
            Fault Type: ${ticket.type} (${faultTypeDesc})
            DT ID: ${ticket.dt_id}
            Feeder ID: ${ticket.feeder_id}
            Affected households: ${ticket.affected_households}
            Pincode: ${ticket.pincode}
            Upstream Pole: ${ticket.upstream_pole_id || 'N/A'}
            Downstream Pole: ${ticket.downstream_pole_id}
            Coordinates: ${ticket.fault_lat}°N, ${ticket.fault_lon}°E
            
            Format the summary precisely like this: "A [type] fault occurred near [location]. Approximately [number] households in PIN [pincode] are without power. Repair crew should proceed to coordinates [coordinates]."`
          }
        ]
      })
    });

    if (!response.ok) {
      throw new Error(`Anthropic API returned status ${response.status}`);
    }

    const data: any = await response.json();
    if (data.content && data.content[0] && data.content[0].text) {
      const summaryText = data.content[0].text.trim();
      console.log('[AI] Summary generated successfully via Claude.');
      return summaryText;
    }

    throw new Error('Invalid response shape from Anthropic API');
  } catch (err) {
    console.warn('[AI] Claude summary API invocation failed. Falling back to default template. Error:', err);
    return defaultSummary;
  }
}
