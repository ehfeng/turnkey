import { acceptsRequestOrigin } from './request-origin.mjs';
import {WebSocketServer} from 'ws';

// Install alongside Vite HMR and the legacy walkthrough room service. A
// nonmatching upgrade belongs to another listener on the shared HTTP server.
export function installBranchUpgrades(server, {matches, prepare}) {
  const http = server.httpServer;
  if (!http) return;
  const wss = new WebSocketServer({noServer:true, maxPayload:32_768});
  const upgrade = async (req, socket, head) => {
    if (!matches((req.url ?? '').split('?')[0])) return;
    const handleError = () => socket.destroy();
    socket.once('error', handleError);
    try {
      const url = new URL(req.url, (req.socket.encrypted ? 'https://' : 'http://') + req.headers.host);
      const request = new Request(url, {method:'GET', headers:req.headers});
      if (!acceptsRequestOrigin(request)) {
        throw Object.assign(new Error('Foreign origin'),{status:403});
      }
      const attach = await prepare(request,req);
      if (socket.destroyed) return;
      wss.handleUpgrade(req,socket,head,ws => { socket.off('error',handleError); attach(ws); });
    } catch (error) {
      if (!socket.destroyed) {
        const status = [400,401,403,404,409,410].includes(error.status) ? error.status : 503;
        socket.end('HTTP/1.1 ' + status + ' Subscription unavailable\r\nConnection: close\r\n\r\n');
      }
    }
  };
  http.on('upgrade',upgrade);
  http.once('close',() => {
    http.off('upgrade',upgrade);
    for (const ws of wss.clients) ws.close(1001,'Server closed');
    wss.close();
  });
}
