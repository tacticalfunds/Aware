// Catalog searches and table filtering run in the browser. A model cannot
// choose arbitrary URLs or local paths. Only the user can attach a local file.
const Tables = (() => {
  const maxBytes = 16 * 1024 * 1024;
  const cap = 50000;
  const portals = new Set(["data.cityofnewyork.us","data.cityofchicago.org","data.seattle.gov",
    "data.sfgov.org","data.ny.gov","data.lacity.org","data.austintexas.gov","data.boston.gov",
    "data.transportation.gov","data.wa.gov","data.montgomerycountymd.gov","data.oregon.gov",
    "data.colorado.gov","data.cdc.gov","data.cityofberkeley.info","data.cityofboston.gov",
    "data.kingcounty.gov","data.cityofmadison.com","data.nola.gov","data.cambridgema.gov"]);
  let local=null;
  const cache=new Map();

  function csv(text) {
    const rows=[];
    let columns, fields=[], field="", quoted=false;
    function line(){
      fields.push(field);
      field="";
      if(fields.length===1 && !fields[0].trim()){fields=[];return}
      if(!columns){
        columns=fields.map(k=>k.trim());
        if(columns.some(k=>!k)||new Set(columns).size!==columns.length)throw Error("CSV needs unique, nonempty headers.");
      }else{
        if(fields.length!==columns.length)throw Error("Column count differs at data row "+(rows.length+1));
        rows.push(Object.fromEntries(columns.map((k,i)=>[k,fields[i]])));
        if(rows.length>cap)throw Error("Use at most 50,000 local rows.");
      }
      fields=[];
    }
    for(let i=0;i<text.length;i++){
      const c=text[i];
      if(quoted){
        if(c==='"'&&text[i+1]==='"'){field+='"';i++}
        else if(c==='"')quoted=false;
        else field+=c;
      }else if(c==='"'&&!field)quoted=true;
      else if(c===','){fields.push(field);field="";if(fields.length>500)throw Error("Too many fields.")}
      else if(c==='\n'||c==='\r'){line();if(c==='\r'&&text[i+1]==='\n')i++}
      else field+=c;
    }
    if(quoted)throw Error("Unclosed CSV quotation.");
    if(field || fields.length)line();
    return rows;
  }

  function parse(name, text) {
    text=text.replace(/^\uFEFF/,"");
    let rows=/\.csv$/i.test(name)?csv(text):JSON.parse(text);
    if(rows?.type==="FeatureCollection"&&Array.isArray(rows.features)){
      rows=rows.features.map(f=>({...f.properties,geometry:f.geometry}));
    }
    if(!Array.isArray(rows)||!rows.length||rows.length>cap||rows.some(r=>!r||typeof r!=="object"||Array.isArray(r)))
      throw Error("Select 1–50,000 records as CSV, an array of JSON objects or a GeoJSON FeatureCollection.");
    return rows;
  }

  function fields(rows) {
    const keys=new Set();
    for(const row of rows)for(const key of Object.keys(row)){
      keys.add(key);
      if(keys.size>500)throw Error("Table exceeds 500 fields.");
    }
    return [...keys];
  }

  function bounds(geometry){
    // Standard GeoJSON order is longitude, latitude. Avoid assuming a CRS for CSV strings.
    let box=null;
    function visit(p){
      if(!Array.isArray(p))return;
      if(Number.isFinite(p[0])&&Number.isFinite(p[1])){
        const [x,y]=p;
        if(Math.abs(x)>180||Math.abs(y)>90)return;
        if(!box)box=[x,y,x,y];
        else box=[Math.min(x,box[0]),Math.min(y,box[1]),Math.max(x,box[2]),Math.max(y,box[3])];
      }else for(const pair of p)visit(pair);
    }
    visit(geometry?.coordinates);
    return box;
  }

  function analyze(rows,{filters=[],groupBy,columns=[],bbox,geometry="geometry"}={}){
    const keys=fields(rows);
    const requireKey=k=>{if(!keys.includes(k))throw Error("Unknown field "+k+". Available: "+keys.join(", "))};
    if(!Array.isArray(filters)||filters.length>12||!Array.isArray(columns)||columns.length>10)
      throw Error("Use up to twelve filters and ten sample fields.");
    columns.forEach(requireKey);
    const counts=[rows.length+" input records"];
    for(const {field,op,value} of filters){
      requireKey(field);
      if(!["eq","contains","gte","lte"].includes(op)||!["number","string"].includes(typeof value)||!String(value).trim())
        throw Error("Provide an operator and nonempty value.");
      const target=String(value).trim().toLowerCase();
      if(["gte","lte"].includes(op)&&!Number.isFinite(Number(target)))throw Error("Numeric filter requires a number.");
      rows=rows.filter(row=>{
        const v=String(row[field]??"").trim().toLowerCase();
        if(!v)return false;
        if(op==="eq")return v===target;
        if(op==="contains")return v.includes(target);
        return Number.isFinite(Number(v)) && (op==="gte"?Number(v)>=Number(target):Number(v)<=Number(target));
      });
      counts.push(field+" "+op+" "+value+" → "+rows.length);
    }
    if(bbox){
      requireKey(geometry);
      if(!Array.isArray(bbox)||bbox.length!==4||!bbox.every(Number.isFinite)||bbox[0]>bbox[2]||bbox[1]>bbox[3]||
        bbox.some((v,i)=>Math.abs(v)>(i%2?90:180)))throw Error("Use [west,south,east,north] in degrees.");
      rows=rows.filter(row=>{
        const box=bounds(row[geometry]);
        return box && box[0]<=bbox[2] && box[2]>=bbox[0] && box[1]<=bbox[3] && box[3]>=bbox[1];
      });
      counts.push("Geometry envelope overlaps "+bbox+" → "+rows.length+" (coarse candidate filter)");
    }
    const lines=[counts.join("\n"),"Fields: "+keys.slice(0,80).join(", ")];
    if(groupBy){
      requireKey(groupBy);
      const groups=new Map();
      for(const row of rows){
        const name=String(row[groupBy]??"").trim();
        if(name)groups.set(name,(groups.get(name)||0)+1);
      }
      lines.push(groups.size+" distinct nonempty "+groupBy+" values. Largest groups: "+
        [...groups].sort((a,b)=>b[1]-a[1]).slice(0,20).map(([k,n])=>k.slice(0,100)+" ("+n+")").join(", "));
    }
    if(columns.length) lines.push("Sample (first five): "+JSON.stringify(rows.slice(0,5).map(row=>
      Object.fromEntries(columns.map(k=>[k,JSON.stringify(row[k]??null).slice(0,160)])))));
    return lines.join("\n").slice(0,6500);
  }

  async function read(url) {
    const res=await fetch(url,{credentials:"omit",referrerPolicy:"no-referrer",redirect:"error",signal:AbortSignal.timeout(24000)});
    if(!res.ok) throw Error("Public dataset service returned HTTP "+res.status);
    const reader=res.body.getReader(), decoder=new TextDecoder();
    let size=0,text="";
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.byteLength;
      if(size>maxBytes){await reader.cancel();throw Error("Table exceeds 16 MiB. Import a smaller subset.")}
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  }

  async function discover({query,portal}){
    if(!String(query||"").trim()||query.length>180)throw Error("Use a short public dataset query.");
    const params=new URLSearchParams({q:query,only:"datasets",limit:6});
    if(portal)params.set("search_context",portal);
    const data=await read("https://api.us.socrata.com/api/catalog/v1?"+params);
    const lines=data.results.map(({resource:r,metadata:m,permalink})=>
      [r.name,permalink,"portal="+m.domain+" id="+r.id,portals.has(m.domain)?"queryable":"catalog only",
       "Updated: "+(r.data_updated_at||"unknown"),"Fields: "+(r.columns_field_name||[]).slice(0,45).join(", ")].join(" · "));
    return lines.join("\n")||"No matching entries in this catalog.";
  }

  async function query(input){
    if(input.id==="local"){
      if(!local)throw Error("No local dataset attached. Reattach the file after reopening a case.");
      return local.label+"\n"+analyze(local.rows,input);
    }
    if(!portals.has(input.portal)||!/^[a-z0-9]{4}-[a-z0-9]{4}$/.test(input.id))throw Error("Use a queryable portal and catalog ID.");
    const url="https://"+input.portal+"/resource/"+input.id+".json?$limit=10001";
    if(!cache.has(url)){
      if(cache.size>=3)cache.delete(cache.keys().next().value);
      cache.set(url,read(url).catch(err=>{cache.delete(url);throw err}));
    }
    const rows=await cache.get(url);
    if(!Array.isArray(rows)||!rows.length)throw Error("Dataset unavailable or empty.");
    return url+"\n"+(rows.length>10000?"Partial table. Counts apply to the first 10,000 records only.\n":"")+
      analyze(rows.slice(0,10000),input);
  }

  function clear(){
    local=null;cache.clear();
    document.getElementById("tableNote").hidden=true;
    document.getElementById("tableInput").value="";
  }
  function wire(){
    const input=document.getElementById("tableInput");
    document.getElementById("tableBtn").onclick=()=>input.click();
    document.getElementById("removeTable").onclick=clear;
    input.onchange=async()=>{
      const file=input.files[0];
      if(!file)return;
      const label=document.getElementById("tableLabel");
      local=null;
      document.getElementById("tableNote").hidden=false;
      label.textContent="Reading table…";
      try{
        if(file.size>maxBytes)throw Error("Choose a file under 16 MiB.");
        const text=await file.text();
        if(input.files[0]!==file)return;
        const rows=parse(file.name,text);
        const columns=fields(rows);
        local={rows,label:file.name+" · "+rows.length+" rows",columns};
        label.textContent=local.label+" · Model can read field names, counts and requested samples.";
      }catch(e){label.textContent="Could not attach table. "+e.message}
    };
  }
  return {discover,query,parse,analyze,clear,wire,
    description:()=>local?local.label+". Use query_dataset with id local. Fields: "+local.columns.join(", "):""};
})();

const TABLE_TOOLS=[
  {name:"discover_datasets",description:"Search the public Socrata catalog for government and municipal infrastructure datasets. Returns field names and IDs. Use query_dataset on queryable results.",
   input_schema:{type:"object",required:["query"],properties:{query:{type:"string"},portal:{type:"string",description:"Optional domain e.g. data.cityofnewyork.us"}}}},
  {name:"query_dataset",description:"Inspect or filter a public table or user attached local table. Returns progressive counts, distinct groups and optional first five sample rows. Case-insensitive text, inclusive numeric bounds. Reuse the same table to test alternative assumptions. Never extrapolate partial counts.",
   input_schema:{type:"object",required:["id"],properties:{
     id:{type:"string",description:"Catalog ID or local"},portal:{type:"string"},
     filters:{type:"array",items:{type:"object",required:["field","op","value"],properties:{
       field:{type:"string"},op:{type:"string",enum:["eq","contains","gte","lte"]},value:{type:"string"}
     }}},groupBy:{type:"string"},columns:{type:"array",items:{type:"string"},description:"Sample only the necessary public fields."},
     bbox:{type:"array",items:{type:"number"},description:"Optional GeoJSON envelope overlap [west,south,east,north] in degrees"},
     geometry:{type:"string",description:"GeoJSON geometry field, default geometry"}
   }}}
];
const TABLE_EXECUTORS={discover_datasets:Tables.discover,query_dataset:Tables.query};
