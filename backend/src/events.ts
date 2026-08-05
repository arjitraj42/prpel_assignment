import { Request, Response } from 'express';

// Track active SSE client connections
let sseClients: Response[] = [];

/**
 * Express handler to subscribe to Server-Sent Events (SSE).
 */
export function handleEventsSubscription(req: Request, res: Response) {
  // Set SSE-specific headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no' // Prevent buffering in reverse proxies like Nginx
  });

  
  // Write initial event to open connection
  res.write('retry: 10000\n');
  res.write('event: connection_established\ndata: {"status": "connected"}\n\n');

  // Register client
  sseClients.push(res);
  console.log(`[SSE] Client connected. Active clients: ${sseClients.length}`);

  // Clean up on client connection close
  req.on('close', () => {
    sseClients = sseClients.filter(client => client !== res);
    console.log(`[SSE] Client disconnected. Active clients: ${sseClients.length}`);
  });
}

/**
 * Broadcasts an event to all connected Server-Sent Event clients.
 */
export function broadcastSSE(event: 'ticket:created' | 'ticket:updated' | 'restoration:detected', data: any) {
  const message = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(client => {
    try {
      client.write(message);
    } catch (err) {
      console.error('[SSE] Failed to write message to client:', err);
    }
  });
}
