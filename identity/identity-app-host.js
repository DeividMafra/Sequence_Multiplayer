'use strict';

// Install this middleware before express.static(), body parsers and app routes.
// The host retains its own PIN/controller/room/seat authorization after this gate.
function appMiddleware(gate){
 if(!gate||typeof gate.handle!=='function')throw new TypeError('Enabled identity gate required');
 return (req,res,next)=>{Promise.resolve(gate.handle(req,res)).then(handled=>{if(!handled)next();},next);};
}

// Each protected message and outbound update is checked against current central
// authorization. An idle connection is also closed within five seconds of a
// missed/revoked authorization check. Limit queued work to avoid unbounded floods.
function guardSocket(gate,req,ws,{intervalMs=5000}={}){
 if(!Number.isInteger(intervalMs)||intervalMs<100||intervalMs>5000)throw new TypeError('Invalid socket check interval');
 const originalSend=ws.send.bind(ws),originalEmit=ws.emit.bind(ws);
 let queue=Promise.resolve(),pending=0,closed=false;
 const deny=()=>{if(!closed){closed=true;ws.close(4001,'Authorization expired');}};
 const authorized=async()=>{
  if(closed)return false;
  try{if(await gate.guardUpgrade(req))return true;}catch{}
  deny();return false;
 };
 function schedule(work,onDenied){
  if(closed||pending>=32){deny();onDenied?.();return;}
  pending++;
  queue=queue.then(async()=>{if(await authorized())work();else onDenied?.();}).catch(deny).finally(()=>pending--);
 }
 ws.send=function(...args){
  const callback=typeof args.at(-1)==='function'?args.at(-1):null;
  schedule(()=>originalSend(...args),()=>callback?.(new Error('Authorization expired')));
 };
 ws.emit=function(event,...args){
  if(event==='message'){schedule(()=>originalEmit(event,...args));return true;}
  return originalEmit(event,...args);
 };
 const timer=setInterval(()=>{schedule(()=>{});},intervalMs);timer.unref?.();
 ws.once('close',()=>{closed=true;clearInterval(timer);});
 return {close:deny};
}

// Replace WebSocketServer({server,...}) with WebSocketServer({noServer:true}).
// Only this listener may upgrade the protected server; otherwise an earlier
// unguarded upgrade listener would bypass authentication.
function appUpgrade(gate,wss,{path='/ws'}={}){
 if(!/^\/[A-Za-z0-9/_-]+$/.test(path))throw new TypeError('Invalid WebSocket path');
 return async(req,socket,head)=>{
  let pathname;try{pathname=new URL(req.url,'https://app.invalid').pathname;}catch{}
  const identity=pathname===path?await gate.guardUpgrade(req):null;
  if(!identity){socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n');socket.destroy();return;}
  req.bscIdentity=identity;
  wss.handleUpgrade(req,socket,head,ws=>{guardSocket(gate,req,ws);wss.emit('connection',ws,req);});
 };
}
module.exports={appMiddleware,appUpgrade,guardSocket};
