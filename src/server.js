import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import mime from 'mime-types';
import { v4 as uuid, validate as isUuid } from 'uuid';
import { FileSystemStorage } from './storage/filesystem.js';
import { loadEncryption } from './storage/encryption.js';
import { createDb } from './db/index.js';

const PORT = Number(process.env.PORT || 8080);
const ROOT = process.env.STORAGE_ROOT || './data/objects';
const TMP = process.env.TMP_ROOT || './data/tmp';
const PUBLIC = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const API_KEY = process.env.STORAGE_API_KEY || 'change-me';
const PRESIGN_SECRET = process.env.PRESIGN_SECRET || 'change-this';
const MAX = Number(process.env.MAX_OBJECT_SIZE || 100 * 1024 * 1024 * 1024);

fs.mkdirSync(ROOT, { recursive: true }); fs.mkdirSync(TMP, { recursive: true });
const encryption = loadEncryption();
const db = await createDb();
const storage = new FileSystemStorage(ROOT, TMP, encryption);
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));

function auth(req, res, next) {
  if (req.path === '/api/v1/health' || req.path.startsWith('/objects/')) return next();
  const key = req.get('x-api-key');
  if (key !== API_KEY) return res.status(401).json({ error: 'Unauthorized' });
  next();
}
app.use(auth);

function sign(bucket, key, expires) {
  return crypto.createHmac('sha256', PRESIGN_SECRET).update(`${bucket}\n${key}\n${expires}`).digest('hex');
}
function publicUrl(bucket, key, expires, sig) {
  return `${PUBLIC}/objects/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}?expires=${expires}&sig=${sig}`;
}
function verifySig(bucket, key, expires, sig) {
  if (!expires || !sig || Number(expires) < Math.floor(Date.now()/1000)) return false;
  const expected = sign(bucket, key, expires);
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
}
// Express 5 returns wildcard params as an array of path segments.
function getKey(req) { const key = req.params.key; return Array.isArray(key) ? key.join('/') : key || ''; }
function keyTooLong(key) { return Buffer.byteLength(key) > db.maxKeyBytes; }
function metadata(bucket, key) { return db.get('SELECT * FROM objects WHERE bucket=? AND `key`=?', [bucket,key]); }
async function upsert(bucket,key,result,contentType) {
  const now = new Date().toISOString();
  const etag = `"${result.sha256}"`;
  await db.upsert('objects',
    { bucket, key, size: result.size, sha256: result.sha256, content_type: contentType, etag, encrypted: result.encrypted, created_at: now, updated_at: now },
    ['bucket','key'], ['size','sha256','content_type','etag','encrypted','updated_at']);
  return { ...result, etag };
}

app.get('/api/v1/health', (_,res)=>res.json({ ok:true, service:'object-storage', maxObjectSize:MAX }));

app.put('/api/v1/objects/:bucket/*key', async (req,res,next)=>{
  try {
    const bucket=req.params.bucket, key=getKey(req);
    if (!key) return res.status(400).json({error:'Object key required'});
    if (keyTooLong(key)) return res.status(400).json({error:'Object key too long'});
    const contentType=req.get('content-type') || mime.lookup(key) || 'application/octet-stream';
    const result=await storage.putStream(bucket,key,req,MAX);
    const meta=await upsert(bucket,key,result,contentType);
    res.status(201).json({ bucket,key,size:meta.size,sha256:meta.sha256,etag:meta.etag,contentType,url:`${PUBLIC}/objects/${bucket}/${key}` });
  } catch(e) { if(e.code==='LIMIT') return res.status(413).json({error:e.message}); next(e); }
});

async function serveObject(req,res,allowPresigned=true) {
  const bucket=req.params.bucket, key=getKey(req);
  if (allowPresigned && !verifySig(bucket,key,req.query.expires,req.query.sig)) return res.status(403).json({error:'Invalid or expired URL'});
  const meta=await metadata(bucket,key); if(!meta || !(await storage.exists(bucket,key))) return res.status(404).json({error:'Object not found'});
  const file=await storage.open(bucket,key,meta.encrypted); const range=req.headers.range;
  res.setHeader('Accept-Ranges','bytes'); res.setHeader('Content-Type',meta.content_type || 'application/octet-stream'); res.setHeader('ETag',meta.etag);
  res.setHeader('Content-Disposition',`inline; filename*=UTF-8''${encodeURIComponent(path.basename(key))}`);
  let start, end, length=file.size;
  if (range) {
    const m=/bytes=(\d*)-(\d*)/.exec(range); if(!m) { await file.close(); return res.status(416).end(); }
    start=m[1]?Number(m[1]):Math.max(0,file.size-Number(m[2])); end=m[2]&&m[1]?Number(m[2]):file.size-1;
    if(start> end || start<0 || end>=file.size) { await file.close(); return res.status(416).set('Content-Range',`bytes */${file.size}`).end(); }
    res.status(206).set('Content-Range',`bytes ${start}-${end}/${file.size}`); length=end-start+1;
  }
  res.setHeader('Content-Length',length);
  if (req.method==='HEAD') { await file.close(); return res.end(); }
  // pipeline tears down the response if reading or decryption fails part way.
  await pipeline(file.stream(start,end),res).catch(e=>{ if(e.code!=='ERR_STREAM_PREMATURE_CLOSE') throw e; });
}
app.get('/objects/:bucket/*key', (req,res,next)=>serveObject(req,res,true).catch(next));
app.get('/api/v1/objects/:bucket/*key', (req,res,next)=>serveObject(req,res,false).catch(next));
app.head('/api/v1/objects/:bucket/*key', async (req,res,next)=>{ try { const m=await metadata(req.params.bucket,getKey(req)); if(!m)return res.sendStatus(404); res.set({'Content-Length':String(m.size),'Content-Type':m.content_type||'application/octet-stream','ETag':m.etag}).end(); }catch(e){next(e)} });

app.get('/api/v1/url/:bucket/*key', async (req,res)=>{
  const key=getKey(req), m=await metadata(req.params.bucket,key); if(!m)return res.status(404).json({error:'Object not found'});
  const ttl=Math.min(Math.max(Number(req.query.ttl||3600),1),7*24*3600); const expires=Math.floor(Date.now()/1000)+ttl; const sig=sign(req.params.bucket,key,expires);
  res.json({url:publicUrl(req.params.bucket,key,expires,sig),expiresAt:new Date(expires*1000).toISOString()});
});

app.delete('/api/v1/objects/:bucket/*key', async (req,res,next)=>{try{const b=req.params.bucket,k=getKey(req); await storage.remove(b,k); await db.run('DELETE FROM objects WHERE bucket=? AND `key`=?',[b,k]);res.status(204).end()}catch(e){next(e)}});

app.get('/api/v1/objects/:bucket', async (req,res)=>{
  const prefix=String(req.query.prefix||''); const limit=Math.min(Math.max(Math.trunc(Number(req.query.limit))||100,1),1000);
  const rows=await db.all('SELECT `key`,size,content_type,etag,created_at,updated_at FROM objects WHERE bucket=? AND `key` LIKE ? ORDER BY `key` LIMIT ?',[req.params.bucket,prefix+'%',limit]);
  res.json({bucket:req.params.bucket,objects:rows,nextCursor:null});
});

// Multipart API: each part is streamed directly to a temporary file.
app.post('/api/v1/multipart/:bucket/*key', async (req,res,next)=>{const b=req.params.bucket,k=getKey(req),id=uuid(),now=new Date().toISOString();
  // "/multipart/<uploadId>/complete" also matches this pattern; let the completion route handle it.
  if(isUuid(b)&&k==='complete')return next();
  if(keyTooLong(k))return res.status(400).json({error:'Object key too long'});
  await db.run('INSERT INTO multipart_uploads(upload_id,bucket,`key`,content_type,created_at) VALUES(?,?,?,?,?)',[id,b,k,req.get('content-type')||mime.lookup(k)||'application/octet-stream',now]);res.status(201).json({uploadId:id,bucket:b,key:k});});
app.put('/api/v1/multipart/:uploadId/:partNumber', async (req,res,next)=>{try{const p=await db.get("SELECT * FROM multipart_uploads WHERE upload_id=? AND status='active'",[req.params.uploadId]);if(!p)return res.status(404).json({error:'Upload not found'});const n=Number(req.params.partNumber);if(!Number.isInteger(n)||n<1||n>10000)return res.status(400).json({error:'Invalid part number'});const {path:file,size,sha256:sha,encrypted}=await storage.putPart(p.upload_id,n,req,MAX);await db.upsert('multipart_parts',{upload_id:p.upload_id,part_number:n,path:file,size,sha256:sha,encrypted,created_at:new Date().toISOString()},['upload_id','part_number'],['path','size','sha256','encrypted','created_at']);res.status(201).json({uploadId:p.upload_id,partNumber:n,size,sha256:sha,etag:`"${sha}"`});}catch(e){if(e.code==='LIMIT') return res.status(413).json({error:'Part too large'}); next(e)}});
async function* readParts(parts) { for (const part of parts) yield* (await storage.openPart(part.path,part.encrypted)).stream(); }
app.post('/api/v1/multipart/:uploadId/complete', async (req,res,next)=>{try{const p=await db.get("SELECT * FROM multipart_uploads WHERE upload_id=? AND status='active'",[req.params.uploadId]);if(!p)return res.status(404).json({error:'Upload not found'});const parts=await db.all('SELECT * FROM multipart_parts WHERE upload_id=? ORDER BY part_number',[p.upload_id]);if(!parts.length)return res.status(400).json({error:'No parts'});const result=await storage.putStream(p.bucket,p.key,readParts(parts),MAX);const meta=await upsert(p.bucket,p.key,result,p.content_type);await db.run("UPDATE multipart_uploads SET status='completed' WHERE upload_id=?",[p.upload_id]);for(const part of parts)await fs.promises.rm(part.path,{force:true});res.status(201).json({bucket:p.bucket,key:p.key,size:meta.size,sha256:meta.sha256,etag:meta.etag,url:`${PUBLIC}/api/v1/objects/${p.bucket}/${p.key}`});}catch(e){if(e.code==='LIMIT') return res.status(413).json({error:e.message}); next(e)}});
app.delete('/api/v1/multipart/:uploadId',async(req,res,next)=>{try{const p=await db.get('SELECT * FROM multipart_uploads WHERE upload_id=?',[req.params.uploadId]);if(!p)return res.sendStatus(404);const parts=await db.all('SELECT path FROM multipart_parts WHERE upload_id=?',[p.upload_id]);for(const x of parts)await fs.promises.rm(x.path,{force:true});await db.run('DELETE FROM multipart_parts WHERE upload_id=?',[p.upload_id]);await db.run('DELETE FROM multipart_uploads WHERE upload_id=?',[p.upload_id]);res.status(204).end()}catch(e){next(e)}});

app.use((err,req,res,next)=>{console.error(err);if(res.headersSent)return next(err);res.status(500).json({error:err.message||'Internal server error'});});
app.listen(PORT,()=>console.log(`Object Storage listening on :${PORT} (encryption at rest: ${encryption.enabled?'enabled':'disabled'})`));
