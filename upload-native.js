require('dotenv').config({quiet:true});
const fs=require('fs'),path=require('path'),crypto=require('crypto'),https=require('https');
const {query,run}=require('./src/db');
const id=process.env.MUSIC_B2_KEY_ID.trim(), key=process.env.MUSIC_B2_APP_KEY.trim();
const bucket=process.env.MUSIC_B2_BUCKET.trim();
function req(url,opts,body){return new Promise((res,rej)=>{const r=https.request(url,opts,x=>{let d="";x.on("data",c=>d+=c);x.on("end",()=>res({code:x.statusCode,body:d}))});r.on("error",rej);if(body)r.write(body);r.end()})}
const [song,title,artist,cover,owner]=process.argv.slice(2);
(async()=>{
  const auth=Buffer.from(id+":"+key).toString("base64");
  const a=await req("https://api.backblazeb2.com/b2api/v2/b2_authorize_account",{method:"GET",headers:{Authorization:"Basic "+auth}});
  if(a.code!==200){console.log("AUTH FAIL",a.code,a.body.slice(0,200));process.exit(1)}
  const j=JSON.parse(a.body),api=j.apiUrl,tok=j.authorizationToken;
  const bs=await req(api+"/b2api/v2/b2_list_buckets",{method:"POST",headers:{Authorization:tok,"Content-Type":"application/json"}},JSON.stringify({accountId:j.accountId}));
  const b=JSON.parse(bs.body).buckets.find(x=>x.bucketName===bucket);
  if(!b){console.log("BUCKET NOT FOUND:",bucket);process.exit(1)}
  async function upload(src,type,prefix){
    const ext=path.extname(src).toLowerCase(),name=prefix+crypto.randomUUID()+ext;
    const urlRes=await req(api+"/b2api/v2/b2_get_upload_url",{method:"POST",headers:{Authorization:tok,"Content-Type":"application/json"}},JSON.stringify({bucketId:b.bucketId}));
    const u=JSON.parse(urlRes.body);const body=fs.readFileSync(src);const sha=crypto.createHash("sha1").update(body).digest("hex");
    const r=await req(u.uploadUrl,{method:"POST",headers:{Authorization:u.authorizationToken,"X-Bz-File-Name":encodeURIComponent(name),"Content-Type":type,"X-Bz-Content-Sha1":sha,"Content-Length":body.length}},body);
    if(r.code!==200){console.log("UPLOAD FAIL",r.code,r.body.slice(0,300));process.exit(1)}
    return name;
  }
  const soundId=crypto.randomUUID();
  console.log("Uploading song...");
  const an=await upload(song,"audio/mpeg","songs/");
  const base=j.s3ApiUrl.replace(/^https?:\/\//,"");
  const audioUrl=`https://${bucket}.${base}/${an}`;
  let coverUrl=null;
  if(cover){console.log("Uploading cover...");const cn=await upload(cover,"image/jpeg","covers/");coverUrl=`https://${bucket}.${base}/${cn}`}
  let ownerId=null;
  if(owner){const u=await query("SELECT id FROM users WHERE username=$1 LIMIT 1",[owner]);if(!u.rows.length){console.log("No user:",owner);process.exit(1)}ownerId=u.rows[0].id}
  await run("INSERT INTO sounds (id,user_id,title,artist_name,audio_url,cover_art_url) VALUES ($1,$2,$3,$4,$5,$6)",[soundId,ownerId,title,artist,audioUrl,coverUrl]);
  console.log("DONE.",title,"by",artist,"uploaded (id",soundId+")");
  process.exit(0);
})().catch(e=>{console.log("FAILED:",e.message);process.exit(1)});
