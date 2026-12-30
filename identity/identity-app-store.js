'use strict';
const crypto=require('node:crypto');
const APP=/^[A-Za-z0-9_-]{1,64}$/;
const TOKEN=/^[A-Za-z0-9_-]{32,128}$/;
const SID=/^[A-Za-z0-9_-]{16,128}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function digest(purpose,value){
 if(typeof value!=='string'||value.length>4096)throw new TypeError('Invalid app identifier');
 return crypto.createHash('sha256').update(JSON.stringify(['bsc-app-v1',purpose,value])).digest('hex');
}
function opaque(value){if(typeof value!=='string'||!TOKEN.test(value))throw new TypeError('Invalid app token');return value;}
async function transaction(pool,fn){
 const db=await pool.getConnection();
 try{await db.beginTransaction();const result=await fn(db);await db.commit();return result;}
 catch(e){try{await db.rollback();}catch{db.destroy();}throw e;}
 finally{db.release();}
}
function createAppStore({pool,appId,keys,keyId}){
 if(!pool||!APP.test(appId||'')||!(keys instanceof Map)||!APP.test(keyId||'')||!keys.has(keyId))throw new TypeError('Invalid app store configuration');
 for(const [id,key]of keys)if(!APP.test(id)||!Buffer.isBuffer(key)||key.length!==32)throw new TypeError('Invalid app store key');
 function aad(type,id,kid){return Buffer.from(JSON.stringify(['bsc-app-aes256gcm-v1',appId,type,id,kid]));}
 function encrypt(type,id,payload){
  const raw=Buffer.from(JSON.stringify(payload));
  if(raw.length>32768)throw new TypeError('App state too large');
  try{
   const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',keys.get(keyId),iv,{authTagLength:16});
   cipher.setAAD(aad(type,id,keyId));
   const ciphertext=Buffer.concat([cipher.update(raw),cipher.final()]);
   return [keyId,iv.toString('hex'),cipher.getAuthTag().toString('hex'),ciphertext.toString('hex')];
  }finally{raw.fill(0);}
 }
 function decrypt(type,id,row){
  const key=keys.get(row.key_id);
  if(!key||!/^[0-9a-f]{24}$/.test(row.nonce)||!/^[0-9a-f]{32}$/.test(row.auth_tag)||typeof row.ciphertext!=='string'||row.ciphertext.length>65536||!/^(?:[0-9a-f]{2})+$/.test(row.ciphertext))throw new Error('App state unavailable');
  const decipher=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(row.nonce,'hex'),{authTagLength:16});
  decipher.setAAD(aad(type,id,row.key_id));decipher.setAuthTag(Buffer.from(row.auth_tag,'hex'));
  const partial=decipher.update(Buffer.from(row.ciphertext,'hex'));let raw;
  try{raw=Buffer.concat([partial,decipher.final()]);return JSON.parse(raw.toString('utf8'));}
  finally{partial.fill(0);raw?.fill(0);}
 }
 async function savePending({state,browser,verifier,nonce,returnTo}){
  opaque(state);opaque(browser);opaque(verifier);opaque(nonce);
  const id=digest('state',state),bh=digest('browser',browser),enc=encrypt('pending',id,{verifier,nonce,returnTo,browserHash:bh});
  return transaction(pool,async db=>{
   await db.execute('delete from bsc_identity_app_pending where app_id=? and browser_hash=?',[appId,bh]);
   await db.execute('insert into bsc_identity_app_pending (app_id,state_hash,browser_hash,key_id,nonce,auth_tag,ciphertext,expires_at) values (?,?,?,?,?,?,?,unix_timestamp()+180)',[appId,id,bh,...enc]);
  });
 }
 async function takePending(state,browser){
  opaque(state);opaque(browser);const id=digest('state',state),bh=digest('browser',browser);
  return transaction(pool,async db=>{
   const [rows]=await db.execute('select * from bsc_identity_app_pending where app_id=? and state_hash=? and browser_hash=? and expires_at>unix_timestamp() for update',[appId,id,bh]);
   if(rows.length!==1)return null;
   const payload=decrypt('pending',id,rows[0]);
   if(payload.browserHash!==bh)throw new Error('App state unavailable');
   await db.execute('delete from bsc_identity_app_pending where app_id=? and state_hash=?',[appId,id]);
   return payload;
  });
 }
 async function saveSession(token,record,ttl){
  opaque(token);
  if(!UUID.test(record.subject||'')||!SID.test(record.sid||'')||!Number.isSafeInteger(record.epoch)||record.epoch<0||record.epoch>4294967295||!Number.isInteger(ttl)||ttl<1||ttl>28800)throw new TypeError('Invalid app session');
  const id=digest('session',token),enc=encrypt('session',id,record);
  await pool.execute('insert into bsc_identity_app_sessions (app_id,token_hash,subject_id,provider_sid,security_epoch,key_id,nonce,auth_tag,ciphertext,expires_at) values (?,?,?,?,?,?,?,?,?,unix_timestamp()+?)',[appId,id,record.subject,record.sid,record.epoch,...enc,ttl]);
 }
 async function session(token){
  opaque(token);const id=digest('session',token);
  const [rows]=await pool.execute('select * from bsc_identity_app_sessions where app_id=? and token_hash=? and expires_at>unix_timestamp()',[appId,id]);
  if(rows.length!==1)return null;
  const row=rows[0],record=decrypt('session',id,row);
  if(record.subject!==row.subject_id||record.sid!==row.provider_sid||record.epoch!==Number(row.security_epoch))throw new Error('App state unavailable');
  return record;
 }
 async function deleteSession(token){opaque(token);await pool.execute('delete from bsc_identity_app_sessions where app_id=? and token_hash=?',[appId,digest('session',token)]);}
 async function applyLogout({jti,subject,sid}){
  if(typeof jti!=='string'||jti.length<16||jti.length>256||(!UUID.test(subject||'')&&!SID.test(sid||'')))throw new TypeError('Invalid logout');
  return transaction(pool,async db=>{
   try{await db.execute('insert into bsc_identity_app_logout_replays (app_id,jti_hash,expires_at) values (?,?,unix_timestamp()+600)',[appId,digest('logout-jti',jti)]);}
   catch(e){if(e.code==='ER_DUP_ENTRY')return false;throw e;}
   let sql='delete from bsc_identity_app_sessions where app_id=?';const values=[appId];
   if(subject){if(!UUID.test(subject))throw new TypeError('Invalid subject');sql+=' and subject_id=?';values.push(subject);}
   if(sid){if(!SID.test(sid))throw new TypeError('Invalid sid');sql+=' and provider_sid=?';values.push(sid);}
   await db.execute(sql,values);return true;
  });
 }
 const rateKey=Buffer.from(crypto.hkdfSync('sha256',keys.get(keyId),Buffer.from(appId),Buffer.from('bsc-app-rate-limit-v1'),32));
 async function allowLogin(source){
  if(typeof source!=='string'||source.length>128)throw new TypeError('Invalid source');
  const hash=crypto.createHmac('sha256',rateKey).update(source).digest('hex');
  return transaction(pool,async db=>{
   await db.execute('insert into bsc_identity_app_limits (app_id,bucket_hash,attempts,expires_at) values (?,?,1,unix_timestamp()+900) on duplicate key update attempts=if(expires_at<=unix_timestamp(),1,least(attempts+1,100000)),expires_at=if(expires_at<=unix_timestamp(),unix_timestamp()+900,expires_at)',[appId,hash]);
   const [rows]=await db.execute('select attempts from bsc_identity_app_limits where app_id=? and bucket_hash=? for update',[appId,hash]);
   return rows.length===1&&Number(rows[0].attempts)<=30;
  });
 }
 async function cleanup(){
  let removed=0;
  for(const name of ['pending','sessions','logout_replays','limits']){
   const [result]=await pool.execute('delete from bsc_identity_app_'+name+' where app_id=? and expires_at<=unix_timestamp() limit 500',[appId]);removed+=result.affectedRows;
  }
  return removed;
 }
 return {savePending,takePending,saveSession,session,deleteSession,applyLogout,allowLogin,cleanup};
}
module.exports={createAppStore,digest};
