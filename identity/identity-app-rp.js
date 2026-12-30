'use strict';
const crypto=require('node:crypto');
const net=require('node:net');
const {createAppStore}=require('./identity-app-store');
const {trustedSource,SENSITIVE_HEADERS}=require('./identity-http');
const TOKEN=/^[A-Za-z0-9_-]{32,128}$/;
const SID=/^[A-Za-z0-9_-]{16,128}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ACR='urn:bsc:password-totp';
const LOGOUT_EVENT='http://schemas.openid.net/event/backchannel-logout';
function denied(){return new Error('Application identity unavailable');}
function random(){return crypto.randomBytes(32).toString('base64url');}
function exactUrl(value,loopback=false){
 let url;try{url=new URL(value);}catch{throw denied();}
 if(typeof value!=='string'||value.includes('*')||value!==url.href||url.username||url.password||url.search||url.hash||/%|\\|\/\//.test(url.pathname)||
   (url.protocol!=='https:'&&!(loopback&&url.protocol==='http:'&&['127.0.0.1','[::1]'].includes(url.hostname))))throw denied();
 return url;
}
function returnPath(value){
 if(typeof value!=='string'||value.length>2048||!/^\/[A-Za-z0-9/_~.!$&'()*+,;=:@?-]*$/.test(value)||value.startsWith('//')||value.includes('\\'))return '/';
 const parsed=new URL(value,'https://app.invalid');
 return parsed.origin==='https://app.invalid'&&parsed.pathname+parsed.search===value?value:'/';
}
function configuration(env=process.env,{allowInsecureLoopback=false}={}){
 if(env.BSC_IDENTITY_APP_SSO!=='true')return null;
 if(Number(process.versions.node.split('.')[0])<26)throw denied();
 const appId=env.BSC_IDENTITY_APP_ID,clientId=env.BSC_IDENTITY_APP_CLIENT_ID,secret=env.BSC_IDENTITY_APP_CLIENT_SECRET;
 if(!/^[A-Za-z0-9_-]{1,64}$/.test(appId||'')||!/^[A-Za-z0-9_-]{1,80}$/.test(clientId||'')||typeof secret!=='string'||secret.length<32||secret.length>256)throw denied();
 const issuer=exactUrl(env.BSC_IDENTITY_APP_ISSUER,allowInsecureLoopback);
 const origin=exactUrl((env.BSC_IDENTITY_APP_ORIGIN||'')+'/',allowInsecureLoopback);
 if(origin.pathname!=='/'||issuer.pathname==='/'||issuer.pathname.endsWith('/'))throw denied();
 const callback=exactUrl(env.BSC_IDENTITY_APP_REDIRECT_URI,allowInsecureLoopback);
 const postLogout=exactUrl(env.BSC_IDENTITY_APP_POST_LOGOUT_REDIRECT_URI,allowInsecureLoopback);
 const backchannel=exactUrl(env.BSC_IDENTITY_APP_BACKCHANNEL_URI,allowInsecureLoopback);
 if([callback,postLogout,backchannel].some(url=>url.origin!==origin.origin)||new Set([callback.pathname,postLogout.pathname,backchannel.pathname,'/auth/login','/auth/logout']).size!==5)throw denied();
 let raw;try{raw=JSON.parse(env.BSC_IDENTITY_APP_STORE_KEYS);}catch{throw denied();}
 const keyId=env.BSC_IDENTITY_APP_STORE_KEY_ID;
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||!/^[A-Za-z0-9_-]{1,64}$/.test(keyId||'')||!Object.hasOwn(raw,keyId)||Object.keys(raw).length>4)throw denied();
 const keys=new Map(Object.entries(raw).map(([id,key])=>{
  if(!/^[A-Za-z0-9_-]{1,64}$/.test(id)||!/^[0-9a-f]{64}$/.test(key)||key===secret)throw denied();
  return [id,Buffer.from(key,'hex')];
 }));
 if(new Set(Object.values(raw)).size!==keys.size)throw denied();
 const proxies=(env.BSC_IDENTITY_APP_TRUSTED_PROXY_IPS||'').split(',').filter(Boolean);
 if(proxies.some(ip=>!net.isIP(ip)))throw denied();
 return {appId,clientId,secret,issuer,origin,callback,postLogout,backchannel,keys,keyId,proxies,allowInsecureLoopback};
}
function cookieValue(req,name){
 const header=req.headers?.cookie;if(typeof header!=='string')return null;
 const values=header.split(';').map(s=>s.trim()).filter(s=>s.startsWith(name+'='));
 if(values.length!==1)return null;
 const value=values[0].slice(name.length+1);return TOKEN.test(value)?value:null;
}
async function jsonResponse(response,max=32768){
 if(!response.ok||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')||''))throw denied();
 const parts=[];let count=0;
 for await(const chunk of response.body){count+=chunk.length;if(count>max)throw denied();parts.push(chunk);}
 const value=JSON.parse(Buffer.concat(parts).toString('utf8'));
 if(!value||typeof value!=='object'||Array.isArray(value))throw denied();return value;
}
async function readForm(req,max=16384){
 if((req.headers['content-type']||'').split(';')[0]!=='application/x-www-form-urlencoded')throw denied();
 const chunks=[];let length=0;
 for await(const chunk of req){length+=chunk.length;if(length>max)throw denied();chunks.push(chunk);}
 return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}
function sameToken(a,b){return typeof a==='string'&&typeof b==='string'&&a.length===b.length&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));}

// Mount before every protected static/API handler. Initialization errors must
// fail app startup; never catch an enabled factory error and serve publicly.
async function createIdentityApp({env=process.env,pool,store:suppliedStore,fetchImpl=fetch,allowInsecureLoopback=false}={}){
 const cfg=configuration(env,{allowInsecureLoopback});if(!cfg)return null;
 const store=suppliedStore||createAppStore({...cfg,pool});
 const jose=await import('jose');
 const flowName='__Host-bsc_flow_'+cfg.appId,sessionName='__Host-bsc_app_'+cfg.appId;
 const secure=allowInsecureLoopback?'':'; Secure';
 const cookie=(name,value,age,sameSite='Lax')=>name+'='+value+'; Path=/'+secure+'; HttpOnly; SameSite='+sameSite+'; Max-Age='+age;
 const basic='Basic '+Buffer.from(encodeURIComponent(cfg.clientId)+':'+encodeURIComponent(cfg.secret)).toString('base64');
 const request=(url,options={})=>fetchImpl(url,{...options,redirect:'error',signal:AbortSignal.timeout(5000)});
 let metadataPromise,jwks;
 async function metadata(){
  if(!metadataPromise)metadataPromise=(async()=>{
   const d=await jsonResponse(await request(cfg.issuer.href+'/.well-known/openid-configuration'));
   if(d.issuer!==cfg.issuer.href||!Array.isArray(d.code_challenge_methods_supported)||!d.code_challenge_methods_supported.includes('S256'))throw denied();
   for(const key of ['authorization_endpoint','token_endpoint','introspection_endpoint','end_session_endpoint','jwks_uri']){
    const url=exactUrl(d[key],allowInsecureLoopback);if(url.origin!==cfg.issuer.origin||!url.pathname.startsWith(cfg.issuer.pathname+'/'))throw denied();
   }
   jwks=jose.createRemoteJWKSet(new URL(d.jwks_uri),{timeoutDuration:5000,cooldownDuration:1000,cacheMaxAge:300000,[jose.customFetch]:fetchImpl});
   return d;
  })().catch(e=>{metadataPromise=null;throw e;});
  return metadataPromise;
 }
 async function protocolPost(endpoint,body){
  return jsonResponse(await request(endpoint,{method:'POST',headers:{authorization:basic,'content-type':'application/x-www-form-urlencoded',accept:'application/json'},body:new URLSearchParams(body)}));
 }
 async function live(record){
  const d=await metadata(),proof=await protocolPost(d.introspection_endpoint,{token:record.accessToken,token_type_hint:'access_token'});
  const now=Math.floor(Date.now()/1000);
  return proof.active===true&&proof.iss===cfg.issuer.href&&proof.client_id===cfg.clientId&&proof.sub===record.subject&&
    Number.isSafeInteger(proof.exp)&&proof.exp>now&&proof.bsc_security_epoch===record.epoch&&
    proof.acr===ACR&&Array.isArray(proof.amr)&&proof.amr.includes('pwd')&&proof.amr.includes('otp')&&
    (proof.sid===undefined||proof.sid===record.sid);
 }
 async function authenticate(req){
  const token=cookieValue(req,sessionName);if(!token)return null;
  const record=await store.session(token);if(!record)return null;
  if(!await live(record)){await store.deleteSession(token);return null;}
  return Object.freeze({accountId:record.subject,securityEpoch:record.epoch,sessionId:record.sid,csrfToken:record.csrf});
 }
 async function start(req,res,url){
  if(!await store.allowLogin(trustedSource(req)))return send(res,429);
  const state=random(),browser=random(),nonce=random(),verifier=random();
  const values=url.searchParams.getAll('returnTo');
  const target=values.length===1?returnPath(values[0]):'/';
  if([cfg.callback.pathname,cfg.backchannel.pathname,'/auth/login','/auth/logout'].includes(new URL(target,cfg.origin).pathname))return send(res,400);
  await store.savePending({state,browser,nonce,verifier,returnTo:target});
  const d=await metadata(),location=new URL(d.authorization_endpoint);
  for(const [name,value]of Object.entries({client_id:cfg.clientId,redirect_uri:cfg.callback.href,response_type:'code',scope:'openid',state,nonce,code_challenge:crypto.createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}))location.searchParams.set(name,value);
  res.writeHead(303,{...SENSITIVE_HEADERS,'Set-Cookie':cookie(flowName,browser,180),Location:location.href});res.end();return true;
 }
 async function callback(req,res,url){
  if(url.searchParams.getAll('state').length!==1||url.searchParams.getAll('code').length!==1||url.searchParams.has('error'))return send(res,400);
  const browser=cookieValue(req,flowName),state=url.searchParams.get('state'),code=url.searchParams.get('code');
  if(!browser||!TOKEN.test(state)||typeof code!=='string'||code.length<16||code.length>1024)return send(res,403);
  const pending=await store.takePending(state,browser);if(!pending)return send(res,403);
  const d=await metadata(),tokens=await protocolPost(d.token_endpoint,{grant_type:'authorization_code',code,redirect_uri:cfg.callback.href,code_verifier:pending.verifier});
  if(tokens.token_type!=='Bearer'||typeof tokens.access_token!=='string'||tokens.access_token.length>4096||typeof tokens.id_token!=='string'||tokens.id_token.length>16384||!Number.isInteger(tokens.expires_in)||tokens.expires_in<1||tokens.expires_in>28800||tokens.refresh_token!==undefined)throw denied();
  const {payload:p}=await jose.jwtVerify(tokens.id_token,jwks,{issuer:cfg.issuer.href,audience:cfg.clientId,algorithms:['RS256'],clockTolerance:5,maxTokenAge:300,requiredClaims:['sub','iat','exp','nonce','auth_time','amr','acr','sid','bsc_security_epoch']});
  const now=Math.floor(Date.now()/1000);
  if(!sameToken(p.nonce,pending.nonce)||p.aud!==cfg.clientId||(p.azp!==undefined&&p.azp!==cfg.clientId)||!UUID.test(p.sub)||!SID.test(p.sid)||p.acr!==ACR||!Array.isArray(p.amr)||!p.amr.includes('pwd')||!p.amr.includes('otp')||!Number.isSafeInteger(p.auth_time)||p.auth_time>now+5||p.auth_time<=now-28800||!Number.isSafeInteger(p.bsc_security_epoch)||p.bsc_security_epoch<0)throw denied();
  const record={subject:p.sub,sid:p.sid,epoch:p.bsc_security_epoch,csrf:random(),accessToken:tokens.access_token,idToken:tokens.id_token};
  if(!await live(record))throw denied();
  const ttl=Math.min(tokens.expires_in,p.auth_time+28800-now),session=random();
  if(ttl<1)throw denied();
  const old=cookieValue(req,sessionName);if(old)await store.deleteSession(old);
  await store.saveSession(session,record,ttl);
  res.writeHead(303,{...SENSITIVE_HEADERS,'Set-Cookie':[cookie(flowName,'',0),cookie(sessionName,session,ttl)],Location:returnPath(pending.returnTo)});res.end();return true;
 }
 async function logout(req,res){
  const token=cookieValue(req,sessionName),record=token?await store.session(token):null;
  const form=await readForm(req,2048);
  if(req.headers.origin!==cfg.origin.origin||req.headers['sec-fetch-site']==='cross-site'||form.getAll('csrf').length!==1||!record||!sameToken(form.get('csrf'),record.csrf))return send(res,403);
  await store.deleteSession(token);
  const d=await metadata(),location=new URL(d.end_session_endpoint);
  location.searchParams.set('id_token_hint',record.idToken);location.searchParams.set('post_logout_redirect_uri',cfg.postLogout.href);location.searchParams.set('client_id',cfg.clientId);
  // The hint goes only to the HTTPS issuer. No access token reaches a browser.
  res.writeHead(303,{...SENSITIVE_HEADERS,'Set-Cookie':cookie(sessionName,'',0),Location:location.href});res.end();return true;
 }
 async function backchannel(req,res){
  const form=await readForm(req),values=form.getAll('logout_token');if(values.length!==1||values[0].length>16384)return send(res,400);
  await metadata();
  const {payload:p}=await jose.jwtVerify(values[0],jwks,{issuer:cfg.issuer.href,audience:cfg.clientId,algorithms:['RS256'],typ:'logout+jwt',clockTolerance:5,maxTokenAge:120,requiredClaims:['iat','jti','events']});
  if(p.nonce!==undefined||!p.events||typeof p.events!=='object'||Array.isArray(p.events)||Object.keys(p.events).length!==1||!Object.hasOwn(p.events,LOGOUT_EVENT)||JSON.stringify(p.events[LOGOUT_EVENT])!=='{}'||(!UUID.test(p.sub||'')&&!SID.test(p.sid||''))||(p.sub!==undefined&&!UUID.test(p.sub))||(p.sid!==undefined&&!SID.test(p.sid)))return send(res,400);
  if(!await store.applyLogout({jti:p.jti,subject:p.sub,sid:p.sid}))return send(res,400);
  res.writeHead(200,{...SENSITIVE_HEADERS,'Content-Type':'application/json'});res.end('{}');return true;
 }
 function send(res,status){res.writeHead(status,{...SENSITIVE_HEADERS,'Content-Type':'application/json'});res.end(JSON.stringify({error:status===401?'Please sign in':'Request denied'}));return true;}
 function csrfAllowed(req,identity){
  if(['GET','HEAD','OPTIONS'].includes(req.method))return true;
  return req.headers.origin===cfg.origin.origin&&req.headers['sec-fetch-site']!=='cross-site'&&sameToken(req.headers['x-bsc-app-csrf'],identity.csrfToken);
 }
 function trustedTransport(req){
  if(req.headers.host!==cfg.origin.host)return false;
  if(allowInsecureLoopback||req.socket?.encrypted)return true;
  const source=trustedSource(req);
  return cfg.proxies.includes(source)&&req.headers['x-forwarded-proto']==='https'&&(!req.headers['x-forwarded-host']||req.headers['x-forwarded-host']===cfg.origin.host);
 }
 async function handle(req,res){
  try{
   const url=new URL(req.url,cfg.origin.origin);
   if(!trustedTransport(req))return send(res,400);
   if(url.pathname==='/auth/login')return req.method==='GET'?await start(req,res,url):send(res,405);
   if(url.pathname===cfg.callback.pathname)return req.method==='GET'?await callback(req,res,url):send(res,405);
   if(url.pathname===cfg.backchannel.pathname)return req.method==='POST'?await backchannel(req,res):send(res,405);
   if(url.pathname==='/auth/logout')return req.method==='POST'?await logout(req,res):send(res,405);
   if(url.pathname===cfg.postLogout.pathname){res.writeHead(200,{...SENSITIVE_HEADERS,'Content-Type':'text/plain'});res.end('Signed out.');return true;}
   const identity=await authenticate(req);
   if(!identity){
    if(req.method==='GET'&&(req.headers.accept||'').includes('text/html')){res.writeHead(303,{...SENSITIVE_HEADERS,Location:'/auth/login?returnTo='+encodeURIComponent(returnPath(url.pathname+url.search))});res.end();return true;}
    return send(res,401);
   }
   if(!csrfAllowed(req,identity))return send(res,403);
   req.bscIdentity=identity;
   // Identity protocol responses use a restrictive CSP. Game HTML retains the
   // host's reviewed script/connect/camera policy rather than default-src none.
   for(const name of ['Cache-Control','Pragma','Referrer-Policy','X-Content-Type-Options','X-Frame-Options'])res.setHeader(name,SENSITIVE_HEADERS[name]);
   if(url.pathname==='/auth/session'){
    if(req.method!=='GET')return send(res,405);
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({authenticated:true,csrfToken:identity.csrfToken}));return true;
   }
   return false;
  }catch{return res.headersSent?(res.end(),true):send(res,503);}
 }
 async function guardUpgrade(req){
  try{
   if(!trustedTransport(req)||req.headers.origin!==cfg.origin.origin)return null;
   return await authenticate(req);
  }catch{return null;}
 }
 return {handle,authenticate,guardUpgrade,cleanup:()=>store.cleanup(),configuration:cfg};
}
module.exports={createIdentityApp,configuration,returnPath,cookieValue,ACR,LOGOUT_EVENT};
