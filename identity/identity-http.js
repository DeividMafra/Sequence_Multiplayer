'use strict';
const net=require('node:net');
// Trust ONLY the actual socket. WHC proxy topology must be independently
// verified before enabling routes. A shared proxy bucket is safe but restrictive.
function trustedSource(req){
 const raw=req?.socket?.remoteAddress;
 if(typeof raw!=='string'||!net.isIP(raw))throw Object.assign(new Error('Unavailable client transport'),{statusCode:503});
 if(net.isIP(raw)===4)return raw;
 // WHATWG URL normalizes equivalent IPv6 representations.
 const ipv6=new URL('http://['+raw+']/').hostname.slice(1,-1);
 const mapped=/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv6);
 if(mapped){const a=parseInt(mapped[1],16),b=parseInt(mapped[2],16);return [a>>8,a&255,b>>8,b&255].join('.');}
 return ipv6;
}
const SENSITIVE_HEADERS=Object.freeze({'Cache-Control':'private, no-store, max-age=0','Pragma':'no-cache','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",'X-Frame-Options':'DENY'});
function requireIdentityPost(req,origin){
 if(typeof origin!=='string'||!/^https:\/\/[^/]+$/.test(origin))throw Object.assign(new Error('Identity origin unavailable'),{statusCode:503});
 if(req.method!=='POST')throw Object.assign(new Error('Method not allowed'),{statusCode:405});
 if(req.headers?.origin!==origin||req.headers?.['sec-fetch-site']==='cross-site')throw Object.assign(new Error('Origin denied'),{statusCode:403});
 if((req.headers?.['content-type']||'').split(';')[0].trim().toLowerCase()!=='application/json')throw Object.assign(new Error('JSON required'),{statusCode:415});
}
module.exports={trustedSource,SENSITIVE_HEADERS,requireIdentityPost};
