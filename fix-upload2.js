require('dotenv').config({quiet:true});
const fs=require('fs'),path=require('path'),crypto=require('crypto'),https=require('https');
const {query,run}=require('./src/db');
const id=process.env.MUSIC_B2_KEY_ID.trim(), key=process.env.MUSIC_B2_APP_KEY.trim();
const bucket=process.env.MUSIC_B2_BUCKET.trim();
const endpoint=process.env.MUSIC_B2_ENDPOINT.trim().replace(/^https?:\/\//,'');

function req(url,opts,body,timeoutMs=300000){
  return new Promise((res,rej)=>{
    const r=https.request(url,opts,x=>{let d="";x.on("data",c=>d+=c);x.on("end",()=>res({code:x.statusCode,body:d}))});
    r.on("error",rej);
    r.setTimeout(timeoutMs,()=>r.destroy(new Error("timeout after "+timeoutMs+"ms")));
    if(body)r.write(body);r.end();
  });
}

const [song,title,owner]=process.argv.slice(2);
if(!song||!title){console.log("Usage: node fix-upload2.js SONG 'NAME' [OWNER]");process.exit(1)}
if(!fs.existsSync(song)){console.log("Not found:",song);process.exit(1)}

(async()=>{
  const sz=fs.statSync(song).size;
  console.log("file="+path.basename(song)+" size="+(sz/1024/1024).toFixed(2)+" MB");
  if(sz>60*1024*1024) console.log("WARN: >60 MB — likely slow on mobile data, consider Wi-Fi");

  const auth=Buffer.from(id+":"+key).toString("base64");
  const a=await req("https://api.backblazeb2.com/b2api/v2/b2_authorize_account",{method:"GET",headers:{Authorization:"Basic "+auth}});
  if(a.code!==200){console.log("AUTH FAIL",a.code,a.body.slice(0,200));process.exit(1)}
  const j=JSON.parse(a.body),api=j.apiUrl,tok=j.authorizationToken;
  const bs=await req(api+"/b2api/v2/b2_list_buckets",{method:"POST",headers:{Authorization:tok,"Content-Type":"application/json"}},JSON.stringify({accountId:j.accountId}));
  const b=JSON.parse(bs.body).buckets.find(x=>x.bucketName===bucket);
  if(!b){console.log("BUCKET NOT FOUND:",bucket);process.exit(1)}

  const body=fs.readFileSync(song);
  const sha=crypto.createHash("sha1").update(body).digest("hex");
  const name="songs/"+crypto.randomUUID()+path.extname(song).toLowerCase();

  let ok=false, lastErr=null;
  for(let attempt=1;attempt<=3 && !ok;attempt++){
    try{
      console.log("attempt "+attempt+"/3 getting upload URL...");
      const urlRes=await req(api+"/b2api/v2/b2_get_upload_url",{method:"POST",headers:{Authorization:tok,"Content-Type":"application/json"}},JSON.stringify({bucketId:b.bucketId}),30000);
      if(urlRes.code!==200){console.log("get_upload_url FAIL",urlRes.code,urlRes.body.slice(0,200));continue}
      const u=JSON.parse(urlRes.body);
      console.log("attempt "+attempt+"/3 uploading "+body.length+" bytes...");
      const t0=Date.now();
      const r=await req(u.uploadUrl,{method:"POST",headers:{Authorization:u.authorizationToken,"X-Bz-File-Name":encodeURIComponent(name),"Content-Type":"audio/mpeg","X-Bz-Content-Sha1":sha,"Content-Length":body.length}},body,300000);
      if(r.code!==200){console.log("UPLOAD FAIL",r.code,r.body.slice(0,300));lastErr=r.body.slice(0,300);continue}
      console.log("uploaded in "+((Date.now()-t0)/1000).toFixed(1)+"s -> "+name);
      ok=true;
    }catch(e){console.log("attempt "+attempt+" error:",e.message);lastErr=e.message}
  }
  if(!ok){console.log("FAILED: all attempts failed. last="+(lastErr||"unknown"));process.exit(1)}

  const audioUrl=`https://${bucket}.${endpoint}/${name}`;
  let creator=null;
  if(owner){
    const u=await query("SELECT id FROM users WHERE username=$1 LIMIT 1",[owner]);
    if(!u.rows.length){console.log("WARN: no user "+owner+" — inserting as null creator");}
    else creator=u.rows[0].id;
  }
  const soundId=crypto.randomUUID();
  const sql="INSERT INTO sounds (id,creator_user_id,name,audio_url) VALUES ($1,$2,$3,$4)";
  console.log("SQL:",sql);
  await run(sql,[soundId,creator,title,audioUrl]);
  console.log("DONE. "+title+" inserted (id "+soundId+")");
  console.log("audio="+audioUrl);
  process.exit(0);
})().catch(e=>{console.log("FAILED:",e.message);process.exit(1)});
