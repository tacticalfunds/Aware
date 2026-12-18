// A reversible assessment. Source references must point to returned evidence.
// A tool call proves a lookup ran, never that the model interpreted it correctly.
const REVIEW_TOOLS = [{
  name:"compare_leads",
  description:"Compare rival explanations for a public scene, date or public record. Use actual earlier tool_use_id values for evidence. Revisit after a discriminating check. Each reference resolves to its source tool. This records an assessment and does not verify the interpretation.",
  input_schema:{type:"object",required:["question","alternatives"],properties:{
    question:{type:"string"},
    alternatives:{type:"array",minItems:2,maxItems:5,items:{
      type:"object",required:["claim","supports","conflicts","next"],
      properties:{
        claim:{type:"string"},supports:{type:"array",items:{type:"string"}},
        conflicts:{type:"array",items:{type:"string"}},
        next:{type:"string",description:"Specific observation that could eliminate this alternative, or a remaining uncertainty."}
      }
    }}
  }}
}];

function evidenceIndex(history){
  const sources=new Map(),calls=new Map();
  for(const m of history){
    if(!Array.isArray(m.content))continue;
    for(const b of m.content){
      if(m.role==="assistant" && b.type==="tool_use")calls.set(b.id,b.name);
      if(m.role!=="user" || b.type!=="tool_result" || b.is_error)continue;
      const name=calls.get(b.tool_use_id);
      if(!name || ["compare_leads","log_scene_clues","annotate_image","request_manual_lookup"].includes(name))continue;
      const body=typeof b.content==="string"?b.content:b.content.filter(c=>c.type==="text").map(c=>c.text).join("\n");
      if(!body || /^(error:|no data|unavailable)/i.test(body))continue;
      sources.set(b.tool_use_id,{name,preview:body.replace(/\s+/g," ").slice(0,180)});
    }
  }
  return sources;
}

const REVIEW_EXECUTORS={
  compare_leads({question,alternatives},ctx){
    if(!question || !Array.isArray(alternatives)||alternatives.length<2||alternatives.length>5)
      throw Error("Give a question and two to five alternatives.");
    const evidence=evidenceIndex(ctx.history);
    const refs=new Map();
    function resolve(ids){
      if(!Array.isArray(ids))throw Error("Give source IDs as arrays.");
      return [...new Set(ids)].map(id=>{
        if(!evidence.has(id))throw Error("Missing evidence reference. Use the exact tool_use_id of an earlier successful result or leave the array empty.");
        if(!refs.has(id))refs.set(id,refs.size+1);
        return "["+refs.get(id)+"]";
      }).join(" ")||"none recorded";
    }
    const rows=alternatives.map(alt=>{
      if(!alt.claim||!alt.next||!Array.isArray(alt.conflicts)||!Array.isArray(alt.supports))
        throw Error("Every explanation needs a claim, support, conflict and next check.");
      if(alt.supports.some(id=>alt.conflicts.includes(id)))throw Error("Do not count a result on both sides of the same claim.");
      return alt.claim+"\nSupport · "+resolve(alt.supports)+"\nConflict · "+resolve(alt.conflicts)+"\nTest · "+alt.next;
    });
    const sources=Array.from(refs,([id,i])=>{
      const s=evidence.get(id);
      return "["+i+"] "+s.name+" · "+s.preview;
    });
    return [question,...rows,...sources,"References link prior results. Check independence and source quality before drawing conclusions."].join("\n\n");
  }
};

function archiveReport(rows,url){
  if(!Array.isArray(rows)||rows.length<2)return "No usable archive index records returned. Coverage is unknown.";
  const [keys,...items]=rows;
  const col=keys.indexOf("timestamp"), original=keys.indexOf("original"), status=keys.indexOf("statuscode");
  const sample=items.filter(r=>/^\d{14}$/.test(r[col])).sort((a,b)=>a[col].localeCompare(b[col]));
  if(!sample.length)return "No usable capture timestamps in this sample.";
  const lines=sample.map(r=>{
    const t=r[col],target=r[original]||url;
    return [t.slice(0,4),t.slice(4,6),t.slice(6,8)].join("-")+" UTC · HTTP "+(r[status]||"unknown")+" · https://web.archive.org/web/"+t+"/"+target;
  });
  return ["Archive index sample · "+lines.length+" captures, at most one per month in this query.",
    "Capture dates are not publication or event dates. Index records do not verify page content.",
    ...lines].join("\n");
}
