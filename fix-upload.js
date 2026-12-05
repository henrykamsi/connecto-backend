require('dotenv').config({quiet:true});
const fs=require('fs'),path=require('path'),crypto=require('crypto'),https=require('https');
const {query,run}=require('./src/db');

const id=(process.env.MUSIC_B2_KEY_ID||'').trim();
const key=(process.env.MUSIC_B2_APP_KEY||'').trim();
const bucket=(process.env.MUSIC_B2_BUCKET||'').trim();
const endpoint=(process.env.MUSIC_B2_ENDPOINT||'').trim().replace(/^https?:\/\//,'');
function req(url,opts,body){return new Promise((res,rej)=>{const r=https.request(url,opts,x=>{let d="";x.on("data",c=>d+=c);x.on("end",()=>res({code:x.statusCode,body:d}))});r.on("error",rej);r.setTimeout(120000,()=>r.destroy(new Error("timeout")));if(body)r.write(body);r.end()})}

const [song,title,artist,cover,owner]=process.argv.slice(2);
if(!song||!title||!artist){console.log("Usage: node fix-upload.js SONG TITLE ARTIST [COVER] [OWNER]");process.exit(1)}

(async()=>{
  // 1. Discover columns
  const info=await query("PRAGMA table_info(sounds)");
  const cols=info.rows.map(r=>r.name);
  console.log("sounds columns:",cols.join(", "));

  // 2. Auth to B2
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

  console.log("Uploading song...");
  const an=await upload(song,"audio/mpeg","songs/");
  const audioUrl=`https://${bucket}.${endpoint}/${an}`;
  let coverUrl=null;
  if(cover){console.log("Uploading cover...");const cn=await upload(cover,"image/jpeg","covers/");coverUrl=`https://${bucket}.${endpoint}/${cn}`}

  // 3. Resolve owner column
  const ownerCol = cols.includes("user_id")?"user_id"
                 : cols.includes("owner_id")?"owner_id"
                 : cols.includes("created_by")?"created_by"
                 : cols.includes("profile_id")?"profile_id"
                 : null;

  // 4. Resolve audio/cover column names
  const audioCol = cols.includes("audio_url")?"audio_url"
                 : cols.includes("audio_path")?"audio_path"
                 : cols.includes("url")?"url"
                 : cols.includes("file_url")?"file_url":null;
  const coverCol = cols.includes("cover_art_url")?"cover_art_url"
                 : cols.includes("cover_url")?"cover_url"
                 : cols.includes("cover")?"cover"
                 : cols.includes("image_url")?"image_url":null;

  if(!audioCol){console.log("No audio URL column in sounds. Cannot proceed. cols=",cols);process.exit(1)}

  // 5. Build insert
  const values={ id: crypto.randomUUID(), title, artist_name: artist };
  if(ownerCol){ values[ownerCol]=null; }
  values[audioCol]=audioUrl;
  if(coverCol) values[coverCol]=coverUrl;

  // resolve owner id if username given
  if(owner && ownerCol){
    const u=await query("SELECT id FROM users WHERE username=$1 LIMIT 1",[owner]);
    if(!u.rows.length){console.log("No user with username:",owner,"— inserting unowned");}
    else values[ownerCol]=u.rows[0].id;
  }

  const ks=Object.keys(values);
  const sql=`INSERT INTO sounds (${ks.join(",")}) VALUES (${ks.map((_,i)=>"$"+(i+1)).join(",")})`;
  console.log("SQL:",sql);
  console.log("VAL:",JSON.stringify(values));
  await run(sql,ks.map(k=>values[k]));
  console.log("DONE.",title,"by",artist,"inserted. audio=",audioUrl,coverUrl?("cover="+coverUrl):"");
  process.exit(0);
})().catch(e=>{console.log("FAILED:",e.message);process.exit(1)});
