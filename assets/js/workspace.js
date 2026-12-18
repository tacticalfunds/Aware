// The case journal contains public-facing events only. Never persist keys, hidden
// reasoning, or DOM markup. Replay uses the same renderers as a live run.
const Workspace = (() => {
  const $ = id => document.getElementById(id);
  const all = css => [...document.querySelectorAll(css)];
  const el = (tag, text, cls) => {
    const n = document.createElement(tag);
    if (text != null) n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const paths = {
    chat:"M4 4h16v12H9l-5 4z M8 8h8M8 12h5",
    grid:"M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    folder:"M3 6h7l2 2h9v12H3zM3 11h18",
    settings:"M4 6h5m4 0h7M4 12h10m4 0h2M4 18h2m4 0h10M9 4h4v4H9zM14 10h4v4h-4zM6 16h4v4H6z",
    split:"M3 4h18v16H3zM15 4v16", bottom:"M3 4h18v16H3zM3 14h18",
    expand:"M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6",
    shrink:"M9 3v6H3m18 0h-6V3m0 18v-6h6M3 15h6v6",
    photo:"M3 4h18v16H3zM3 17l6-6 4 4 3-3 5 5M15 8h1",
    check:"M12 2l8 3v6q0 6-8 11Q4 17 4 11V5zM8 11l3 3 5-5",
    map:"M3 5l6-2 6 3 6-2v15l-6 2-6-3-6 2zM9 3v15m6-12v15",
    clip:"M20 11l-9 9a6 6 0 01-8-8l10-10a4 4 0 016 6L9 18a2 2 0 01-3-3l9-9",
    send:"M12 20V4M5 11l7-7 7 7", close:"M5 5l14 14M5 19L19 5",
    pause:"M8 5v14M16 5v14", play:"M6 4l13 8-13 8z",
    download:"M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
    pulse:"M2 12h5l3-8 4 16 3-8h5", plus:"M4 12h16M12 4v16"
  };
  function icon(button, key) {
    button.querySelector("svg")?.remove();
    const svg = document.createElementNS("http://www.w3.org/2000/svg","svg");
    svg.setAttribute("viewBox","0 0 24 24");
    svg.setAttribute("aria-hidden","true");
    svg.innerHTML = '<path d="' + paths[key] + '"/>';
    button.prepend(svg);
  }
  function terrain() {
    // Isometric terrain sampled on a regular grid with elevation contours.
    let lines = "";
    const surface = (x,y) => {
      const hill = (a,b,w,h) => Math.exp(-(((x-a)/w)**2 + ((y-b)/h)**2));
      const z = 91*hill(-17,3,64,44) + 41*hill(85,-12,48,45) + 32*hill(-116,6,45,41);
      return (270+x-y*.62).toFixed(1)+","+(110+y*.65-z+4*Math.sin(x/19+y/27)).toFixed(1);
    };
    for(let y=-84; y<=84; y+=4) {
      let p = "";
      for(let x=-204; x<=204; x+=3) p += surface(x,y)+" ";
      lines += '<polyline points="'+p+'" opacity="'+(.34+.57*Math.cos(y/72))+'"/>';
    }
    $("terrain").innerHTML = '<defs><radialGradient id="fade"><stop offset="35%" stop-color="white"/><stop offset="100%" stop-color="white" stop-opacity="0"/></radialGradient><mask id="mask"><rect width="540" height="182" fill="url(#fade)"/></mask></defs><g mask="url(#mask)" stroke="currentColor" fill="none" stroke-width=".95">'+lines+'</g><g stroke="currentColor" fill="none"><circle cx="250" cy="17" r="8"/><path d="M250 6v22m-11-11h22M85 55h9m-4-5v10m363 26h9m-4-5v10"/></g><circle cx="250" cy="17" r="2.5" fill="currentColor"/>';
  }

  let journal = [], gallery = [], tab = "log", paused = false, replaying = false, detached = false;
  let calls = 0, tools = 0, current = 0, scale = 1;
  const clock = t => new Date(t).toLocaleTimeString([], {hour12:false});
  const labels = {user:"Question",bot:"Response",start:"Investigation started",finish:"Complete",review:"Second opinion",
    error:"Error",refusal:"Declined",retry:"Retry",manual:"Manual check",budget:"ChatGPT",
    tool_call:"Request",tool_result:"Result",text:"Update",usage:"Claude",entities:"Evidence graph",
    visual:"Visual",cost:"Usage",stopped:"Stopped",interrupted:"Interrupted"};
  // Callers that keep the open case beyond this page (autosave, case files) and
  // add to its report. See the case section of main.js.
  let changed = () => {}, extras = () => [];
  function describe(ev) {
    switch(ev.type) {
      case "budget": return "Call " + ev.used + " of " + ev.limit + (ev.used===ev.limit ? " · Final report" : "");
      case "usage": return ev.model;
      case "tool_call": return JSON.stringify(ev.input, null, 2);
      case "visual": return ev.spec.title || ev.spec.type;
      case "entities": return ev.board.total + " entities";
      case "finish": return ev.outcome === "stopped" ? "Stopped by you" : ev.ok ? "Investigation complete" : "Investigation interrupted";
      case "stopped": return "Stopped by you";
      case "interrupted": return "Interrupted by a page reload";
      case "cost": return ev.summary.steps + " model calls";
      default: return String(ev.text || "");
    }
  }
  function record(ev) {
    if (replaying || !labels[ev.type]) return;
    if (detached) {
      if (ev.type!=="user") return;
      reset(false);
    }
    const row = { ...ev, time:Date.now() };
    if (row.type === "tool_result") delete row.images;
    if (ev.type === "user" || ev.type === "bot") $("intro").hidden = true;
    journal.push(row);
    count(row);
    if (!paused) append(row);
    changed();
  }
  function count(row) {
    if (["budget","usage","review"].includes(row.type)) calls++;
    if (row.type === "tool_call") tools++;
    $("totals").textContent = calls + (calls===1?" call":" calls") + " · " + tools + (tools===1?" tool":" tools");
  }
  const purposes = {
    discover_datasets:"Find a relevant public data source",query_dataset:"Check the selected constraints against the table",
    wayback_history:"Check dates in the archive index",compare_leads:"Compare competing explanations",
    inspect_region:"Check a detail against the original pixels",
    log_scene_clues:"Separate observations from possible explanations",
    shadow_windows:"Test which dates and times fit the measured shadows",
    sun_position:"Compare lighting with the proposed capture time",
    place_photos:"Compare independent photographs",street_imagery:"Check the view from the street",
    wildlife_records:"Check the proposed species against observation records",
    annotate_image:"Mark the visual evidence", plot_triangulation:"Check the geometry of the proposed viewpoint",
    web_search:"Look for independent sources", image_metadata:"Check embedded capture information",
    geo_measure:"Compare distances and bearings", osm_find_named:"Check a landmark against the map"
  };
  function matches(s) {
    return s.toLowerCase().includes($("filterLog").value.trim().toLowerCase());
  }
  function append(row) {
    const {type,name} = row;
    const strategy = tab === "strategy";
    if (tab === "visuals") return;
    if (strategy && name!=="compare_leads" && !["user","tool_call","retry","manual","error","refusal","text"].includes(type)) return;
    if (tab === "evidence" && !["tool_result","entities","visual","text","bot"].includes(type)) return;
    const title = row.engine==="ollama" ? "Ollama" : name ? name.replaceAll("_"," ") : labels[type];
    let text = describe(row);
    if (strategy && type === "tool_call") text = [purposes[name] || "Run " + title,
      row.input?.detail || row.input?.query || row.input?.basis || row.input?.why].filter(Boolean).join(" · ");
    if (type==="visual" && row.spec.type==="clues") text = row.spec.rows.map(r=>[r.label,r.observation,r.interpretation,r.check].join(" · ")).join("\n");
    if (!matches(title+" "+text+" "+type+" "+(name||""))) return;
    const box = el("details",null,"entry");
    if (row.ok===false || ["refusal","error"].includes(type)) box.classList.add("bad");
    const head = el("summary");
    head.append(el("time",clock(row.time)),el("b",title),el("small",type==="tool_call"?"CALL":type==="tool_result"?(row.ok?"RESULT":"FAILED"):""));
    box.append(head);
    if (text) box.append(el("div",text,"entry-text"));
    box.open = !!text && (strategy || tab==="evidence" || !["tool_call","tool_result","cost"].includes(type));
    insert(box);
  }
  function insert(node) {
    const feed = $("feed");
    const bottom = feed.scrollHeight-feed.scrollTop-feed.clientHeight < 48;
    feed.querySelector(".empty-monitor")?.remove();
    feed.append(node);
    if (bottom) feed.scrollTop = feed.scrollHeight;
  }
  const hints = {
    log:["Waiting for activity","Tool calls, results and errors appear here as the investigation runs."],
    strategy:["No checks yet","Follow the plan, the purpose of each check and the investigator’s updates."],
    evidence:["No evidence yet","Review observations, sources and conflicting results here."],
    visuals:["No visuals yet","Open maps, evidence graphs and annotated photos here."]
  };
  function refresh() {
    const feed=$("feed");
    feed.replaceChildren();
    const empty=el("div",null,"empty-monitor");
    const symbol=el("span");
    icon(symbol,({log:"pulse",strategy:"map",evidence:"folder",visuals:"photo"})[tab]);
    const [title,hint]=$("filterLog").value ? ["No matches","Try a different filter."] : hints[tab];
    empty.append(symbol,el("b",title),el("p",hint));
    feed.append(empty);
    const items = paused ? journal.slice(0,paused.rows) : journal;
    if(tab==="visuals") gallery.slice(0,paused?paused.count:gallery.length).forEach((item,i)=>{
      if(!matches(item.title+" "+item.node.textContent))return;
      const card=el("article",null,"gallery-card");
      const open=el("button","Open · "+item.title);
      open.onclick=()=>show(i);
      const preview=copyVisual(item.node);
      preview.inert=true;
      card.append(open,preview);
      card.onclick=e=>{if(e.target!==open)show(i)};
      insert(card);
    });
    else items.forEach(append);
  }
  function copyVisual(node) {
    const copy=node.cloneNode(true);
    copy.querySelectorAll(".plan-zoom,.open-visual").forEach(btn=>btn.remove());
    if (copy.matches("details")) copy.open=true;
    copy.querySelectorAll("details").forEach(d=>d.open=true);
    return copy;
  }
  function diagram(node,title) {
    let idx=gallery.findIndex(x=>x.node===node);
    if(idx<0){
      idx=gallery.length;
      gallery.push({node,title});
      if(!node.classList.contains("plan-wrap")) {
        const btn=el("button","Expand","open-visual");
        btn.onclick=()=>show(idx);
        node.before(btn);
      }
    }
    if(tab==="visuals"&&!paused)refresh();
  }
  function zoom(factor) {
    scale = Math.min(4,Math.max(.5,factor));
    $("visualStage").firstElementChild.style.width = (scale*100)+"%";
    $("fit").textContent = scale===1 ? "Fit" : Math.round(scale*100)+"%";
  }
  function show(idx) {
    current=(idx+gallery.length)%gallery.length;
    const item=gallery[current];
    $("visualTitle").textContent=(current+1)+" / "+gallery.length+" · "+item.title;
    $("visualStage").replaceChildren(copyVisual(item.node));
    if(!$("viewer").open)$("viewer").showModal();
    zoom(1);
    $("visualStage").scrollTo(0,0);
  }
  function download() {
    const lines = ["# "+($("caseName").value.trim() || "Aware investigation"), new Date().toISOString(), ...extras()];
    for(const row of journal) {
      lines.push("## "+clock(row.time)+" · "+(row.name || labels[row.type]),describe(row));
      if(row.spec?.rows)for(const c of row.spec.rows)lines.push("- "+[c.label,c.observation,c.interpretation,c.check].join(" · "));
      if(row.spec?.regions)for(const r of row.spec.regions)lines.push("- "+r.label+" "+(r.note||""));
      if(row.board)for(const e of row.board.entities)lines.push("- "+e.value+" ("+e.sources.join(", ")+")");
    }
    const a=el("a");
    a.download="Aware-"+Date.now()+".md";
    a.href=URL.createObjectURL(new Blob([lines.join("\n\n")],{type:"text/markdown"}));
    a.click();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
  }

  // Local snapshots. Keep the list small by storing only IDs and titles as keys.
  function storeCase(action) {
    return new Promise((resolve,reject)=>{
      const open=indexedDB.open("aware-workspace",1);
      open.onupgradeneeded=()=>open.result.createObjectStore("cases");
      open.onerror=()=>reject(open.error);
      open.onblocked=()=>reject(Error("Close other Aware tabs and reopen Cases."));
      open.onsuccess=()=>{
        const db=open.result;
        try{
          const tx=db.transaction("cases","readwrite");
          const request=action(tx.objectStore("cases"));
          tx.oncomplete=()=>resolve(request.result);
          tx.onabort=()=>reject(tx.error);
        }catch(e){reject(e)}
        db.close();
      };
    });
  }
  function notice(error){
    const hint={QuotaExceededError:"Insufficient browser space. Export your report or free space before retrying.",
      SecurityError:"Case storage is blocked by the browser. You can still export this report."};
    $("caseNotice").textContent=hint[error?.name] || error?.message || String(error);
  }
  function bytes(n){
    return n<1048576?Math.ceil(n/1024)+" KiB":(n/1048576).toFixed(1)+" MiB";
  }
  // Save one binary copy per repeated image. Leave unrelated data fields intact.
  async function pack(snapshot){
    const images=[],indices=new Map();
    const json=JSON.stringify(snapshot,function(key,v){
      if(key!=="data"||typeof v!=="string"||v.length<1024||
        !(this.type==="crop"||this.media_type?.startsWith?.("image/")))return v;
      if(!indices.has(v)){indices.set(v,images.length);images.push(v)}
      return {awarePhoto:indices.get(v)};
    });
    let file=new Blob([json]);
    const gzip=typeof CompressionStream==="function" && typeof DecompressionStream==="function" && file.size>4096;
    if(gzip)file=await new Response(file.stream().pipeThrough(new CompressionStream("gzip"))).blob();
    const binary=images.map(data=>new Blob([Uint8Array.from(atob(data),c=>c.charCodeAt(0))]));
    return {file,gzip,binary,size:file.size+binary.reduce((n,item)=>n+item.size,0)};
  }
  async function unpack(value){
    if(!value)throw Error("Saved copy unavailable. Reopen the library.");
    if(!value.file)return value;
    const json=value.gzip?await new Response(value.file.stream().pipeThrough(new DecompressionStream("gzip"))).text():await value.file.text();
    const images=await Promise.all(value.binary.map(blob=>new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result.split(",")[1]);
      reader.onerror=()=>reject(reader.error);
      reader.readAsDataURL(blob);
    })));
    return JSON.parse(json,(k,v)=>k==="data"&&Number.isInteger(v?.awarePhoto)?images[v.awarePhoto]:v);
  }
  function detachCase(){
    detached=journal.some(row=>row.type==="user");
    state.sentImages=[];
    setInvestigationMetadata([]);
  }
  function reset(clearTable=true){
    if(clearTable)Tables.clear();
    detached=false;
    journal=[];gallery=[];calls=tools=0;
    $("caseName").value="";$("filterLog").value="";
    $("totals").textContent="0 calls · 0 tools";
    if(paused) togglePause();
    $("liveStatus").textContent="Ready";
    refresh();
    changed();
  }
  function restore(snapshot) {
    if(state.running)return;
    reset();
    clearAttachment();
    els.chatInput.value="";
    els.chatMessages.querySelectorAll(".msg").forEach(n=>n.remove());
    $("intro").hidden=true;
    state.sentImages=[];
    $("caseName").value=snapshot.title;
    // A case with no model conversation (lookups only) has nothing tied to an
    // engine, so it resumes under whichever one is selected now.
    const resumable=snapshot.engine===state.engine||!snapshot.history?.length;
    state.agentHistory=resumable?snapshot.history:[];
    journal=snapshot.rows;
    replaying=true;
    try{
      let trace;
      for(const row of journal){
        count(row);
        if(row.type==="user"){
          const photos=row.images.map(p=>({...p,url:"data:"+p.media_type+";base64,"+p.data}));
          if(photos.length)state.sentImages=photos;
          pushUserMessage(row.text,photos);
        } else if(row.type==="bot")pushBotMessage(row.text);
        else if(row.type==="start")trace=createTraceBubble();
        else if(row.type==="finish")trace?.finish(row.ok);
        else if(row.type==="visual")trace?.showVisual(row.spec, true);
        else trace?.push(row);
      }
      if(!resumable){
        detachCase();
        pushBotMessage("Opened for viewing. Select **"+snapshot.engine+"** and reopen the case to resume it. Sending a message here starts a new case.");
      } else setInvestigationMetadata(state.sentImages);
    } finally { replaying=false; }
    refresh();chat();$("cases").close();
  }
  async function listCases(){
    const keys=await storeCase(store=>store.getAllKeys());
    const stored=keys.reduce((n,key)=>n+(key[2]||0),0);
    $("storageInfo").textContent=keys.length+" copies · "+bytes(stored)+" recorded size";
    if(navigator.storage?.estimate){
      const storage=await navigator.storage.estimate().catch(()=>null);
      if(storage?.quota)$("storageInfo").textContent+=" · "+bytes(storage.usage)+" used by this site";
    }
    $("caseList").replaceChildren();
    if(!keys.length)$("caseList").append(el("p","No cases saved here yet."));
    for(const key of keys.reverse()){
      const item=el("div",null,"case-row");
      const open=el("button",key[1]+" · "+new Date(key[0]).toLocaleString()+(key[2]?" · "+bytes(key[2]):""));
      open.disabled=!!state.running;
      open.onclick=async()=>{
        if(journal.length&&!confirm("Replace the open case? Save a copy first to keep any unsaved changes."))return;
        try { restore(await unpack(await storeCase(s=>s.get(key)))); } catch(e){notice(e)}
      };
      const remove=el("button","Delete");
      remove.onclick=async()=>{
        if(!confirm("Delete this saved copy from this browser?"))return;
        try {await storeCase(s=>s.delete(key));await listCases()}catch(e){notice(e)}
      };
      item.append(open,remove);$("caseList").append(item);
    }
  }
  function wireCases(){
    $("casesView").onclick=()=>{
      $("caseNotice").textContent=state.running?"Wait for the active investigation to finish before saving or resuming.":detached?"Viewing only. Reopen with the original engine to resume, or send a message to start a new case.":"";
      $("saveCase").querySelector("button").disabled=state.running||detached||!journal.length;
      if(!$("caseName").value)$("caseName").value=journal.find(x=>x.type==="user")?.text.slice(0,60)||"";
      $("cases").showModal();listCases().catch(notice);
    };
    $("closeCases").onclick=()=>$("cases").close();
    $("saveCase").onsubmit=async e=>{
      e.preventDefault();
      const title=$("caseName").value.trim();
      if(!title||state.running||detached||!journal.length)return;
      try{
        const history=state.agentHistory.map(m=>!Array.isArray(m.content)?m:{
          ...m,content:m.content.filter(b=>!["thinking","redacted_thinking"].includes(b.type))
        });
        const snapshot=await pack({title,engine:state.engine,history,rows:journal});
        await storeCase(s=>s.put(snapshot,[Date.now(),title,snapshot.size]));
        await listCases();notice("Saved on this device.");
      }catch(err){notice(err)}
    };
  }
  const body=()=>document.body;
  const small=()=>matchMedia("(max-width: 850px)").matches;
  function chat(directory=false) {
    body().classList.toggle("directory",directory);
    $("chatView").setAttribute("aria-pressed",String(!directory));
    $("toolsView").setAttribute("aria-pressed",String(directory));
    if(directory) {syncToolbarOffset();$("dirSearch").focus()}
  }
  function monitor(visible){
    body().classList.toggle("monitor-off",!visible);
    if(!visible && body().classList.contains("monitor-large"))$("enlarge").click();
    $("monitorBtn").setAttribute("aria-expanded",String(visible));
  }
  let preferredDock="right";
  function layout(pos){
    preferredDock=pos;
    const short=innerHeight<600;
    const bottom=pos==="bottom"&&!short;
    $("dock").hidden=short;
    body().classList.toggle("below",bottom);
    icon($("dock"),bottom?"split":"bottom");
    $("resizeMonitor").setAttribute("aria-orientation",bottom?"horizontal":"vertical");
    awarePrefs.setItem("aware_dock",pos);
  }
  function size(n,bottom){
    const amount=bottom?Math.max(210,Math.min(innerHeight*.62,n)):Math.max(335,Math.min(innerWidth*.56,n));
    const name=bottom?"monitorHeight":"monitorWidth";
    body().style.setProperty("--"+name,amount+"px");
    awarePrefs.setItem("aware_"+name,String(amount));
  }
  function wireResize(){
    for(const bottom of [false,true]){
      const saved=Number(awarePrefs.getItem(bottom?"aware_monitorHeight":"aware_monitorWidth"));
      if(saved>0)size(saved,bottom);
    }
    const bar=$("resizeMonitor");
    bar.onpointerdown=e=>bar.setPointerCapture(e.pointerId);
    bar.onpointermove=e=>{
      if(!bar.hasPointerCapture(e.pointerId))return;
      const bottom=body().classList.contains("below");
      size(bottom?innerHeight-e.clientY:innerWidth-e.clientX,bottom);
    };
    bar.onkeydown=e=>{
      const bottom=body().classList.contains("below");
      if(!e.key.startsWith("Arrow"))return;
      e.preventDefault();
      size((bottom?$("monitor").offsetHeight:$("monitor").offsetWidth)+(["ArrowLeft","ArrowUp"].includes(e.key)?24:-24),bottom);
    };
  }
  let previousMonitor;
  function focusChat(on){
    if(on===body().classList.contains("focus-chat"))return;
    if(on)previousMonitor=!body().classList.contains("monitor-off");
    monitor(on?false:previousMonitor);
    body().classList.toggle("focus-chat",on);
    icon($("widenChat"),on?"shrink":"expand");
    $("widenChat").setAttribute("aria-label",on?"Exit full screen":"Full-screen chat");
    $("widenChat").title=on?"Exit full screen (Esc)":"Full-screen chat (Alt+F)";
    if(!on&&document.fullscreenElement)document.exitFullscreen().catch(()=>{});
    if(on&&document.documentElement.requestFullscreen)document.documentElement.requestFullscreen().catch(()=>{});
  }
  function togglePause(){
    paused=paused?false:{rows:journal.length,count:gallery.length};
    $("pauseLog").title=paused?"Resume live view":"Pause live view";
    $("pauseLog").setAttribute("aria-label",$("pauseLog").title);
    icon($("pauseLog"),paused?"play":"pause");
    $("liveStatus").textContent=paused?"View paused":state.running?"Running":"Ready";
    if(!paused)refresh();
  }
  function busy(on) {
    $("depth").disabled=on;
    $("tableBtn").disabled=$("removeTable").disabled=on;
    $("saveSettings").disabled=on;
    $("compareBtn").disabled=on;
    $("chatForm").querySelector('[type="submit"]').disabled=on;
    $("liveStatus").textContent=paused?"View paused":on?"Running":"Ready";
    $("liveStatus").classList.toggle("working",on);
  }
  function init(){
    function selectNode(event) {
      const g=event.target.closest(".board-svg [data-node]");
      if (!g || (event.type==="keydown" && !["Enter"," "].includes(event.key))) return;
      event.preventDefault();
      const board=g.closest(".board-wrap");
      const connected=new Set([g.dataset.node]);
      board.querySelectorAll("[data-a]").forEach(edge=>{
        const {a,b}=edge.dataset;
        const hit=a===g.dataset.node||b===g.dataset.node;
        edge.style.stroke=hit?"var(--accent)":"var(--border)";
        if(hit){connected.add(a);connected.add(b)}
      });
      board.querySelectorAll("[data-node]").forEach(node=>{
        node.style.opacity=connected.has(node.dataset.node)?"1":".25";
      });
      board.querySelector(".graph-detail").textContent=g.querySelector("title").textContent+
        " · "+(connected.size-1)+" linked nodes in this view";
    }
    document.addEventListener("click",selectNode);
    document.addEventListener("keydown",selectNode);
    all("[data-icon]").forEach(b=>icon(b,b.dataset.icon));
    icon(els.newCase,"plus");terrain();wireCases();
    $("chatView").onclick=()=>chat();
    $("toolsView").onclick=()=>chat(true);
    $("themeSelect").value=document.documentElement.dataset.theme;
    $("themeSelect").onchange=e=>{
      document.documentElement.dataset.theme=e.target.value;
      awarePrefs.setItem("aware_theme",e.target.value);
      document.querySelector('meta[name="theme-color"]').content=getComputedStyle(document.body).backgroundColor;
    };
    $("startPhoto").onclick=()=>$("attachBtn").click();
    all("[data-prompt]").forEach(b=>b.onclick=()=>{$("chatInput").value=b.dataset.prompt;$("chatInput").focus()});
    $("depth").value=state.depth;
    $("depth").oninput=()=>{
      const n=state.depth=depthLimit(Number($("depth").value));
      const label=n<=4?"Economy":n<=10?"Standard":n<=20?"Deep":"Relentless";
      $("depthValue").textContent=label+" · "+n+" calls";
      $("depth").setAttribute("aria-valuetext",label+", maximum "+n+" model calls per message");
      $("depth").style.setProperty("--level",(n-2)/24*100+"%");
      awarePrefs.setItem("aware_depth",String(n));
    };
    $("depth").oninput();
    $("monitorBtn").onclick=()=>monitor(body().classList.contains("monitor-off"));
    $("hideMonitor").onclick=()=>monitor(false);
    $("enlarge").onclick=()=>{
      const big=body().classList.toggle("monitor-large");
      icon($("enlarge"),big?"shrink":"expand");
      $("enlarge").title=big?"Restore monitor":"Expand monitor";
    };
    $("dock").onclick=()=>layout(body().classList.contains("below")?"right":"bottom");
    $("widenChat").onclick=()=>focusChat(!body().classList.contains("focus-chat"));
    document.addEventListener("fullscreenchange",()=>{if(!document.fullscreenElement)focusChat(false)});
    layout(awarePrefs.getItem("aware_dock")||"right");wireResize();monitor(!small());
    matchMedia("(max-height: 599px)").addEventListener("change",()=>layout(preferredDock));
    matchMedia("(max-width: 850px)").addEventListener("change",()=>monitor(!small()));
    all("[data-panel]").forEach(button=>button.onclick=()=>{
      tab=button.dataset.panel;
      all("[data-panel]").forEach(b=>b.setAttribute("aria-pressed",String(b===button)));
      $("filterLog").value="";$("filterLog").placeholder="Filter "+button.textContent.toLowerCase()+"…";
      refresh();
    });
    $("filterLog").oninput=refresh;
    $("pauseLog").onclick=togglePause;
    $("exportLog").onclick=download;
    $("larger").onclick=()=>zoom(scale+.25);
    $("smaller").onclick=()=>zoom(scale-.25);
    $("fit").onclick=()=>zoom(1);
    $("prevVisual").onclick=()=>show(current-1);
    $("nextVisual").onclick=()=>show(current+1);
    $("closeViewer").onclick=()=>$("viewer").close();
    $("viewer").onclose=()=>$("visualStage").replaceChildren();
    document.addEventListener("keydown",e=>{
      if($("viewer").open){
        if(e.key==="ArrowLeft"||e.key==="ArrowRight")show(current+(e.key==="ArrowLeft"?-1:1));
        return;
      }
      if(document.querySelector("dialog[open]"))return;
      if($("settingsModal").classList.contains("open")){
        if(e.key==="Escape")$("settingsModal").classList.remove("open");
        return;
      }
      if(e.altKey&&e.code==="KeyM"){e.preventDefault();chat();$("monitorBtn").click()}
      if(e.altKey&&e.code==="KeyF"){e.preventDefault();chat();$("widenChat").click()}
      if(e.key==="Escape"){
        if(body().classList.contains("monitor-large"))$("enlarge").click();
        else if(small()&&!body().classList.contains("monitor-off"))monitor(false);
        else focusChat(false);
      }
    });
    refresh();
  }
  function report(){
    const last=journal.slice().reverse().find(e=>e.type==="text"||e.type==="bot");
    return last?.text || "";
  }
  /** The open case as data: what a case file or the autosave holds. */
  function snapshot(){
    return {title:$("caseName").value.trim(), engine:state.engine, history:state.agentHistory, rows:journal};
  }
  return {init,record,diagram,chat,reset,busy,report,detachCase,restore,snapshot,
    replaying:()=>replaying, isEmpty:()=>!journal.length,
    onChange:fn=>{changed=fn}, reportExtras:fn=>{extras=fn}};
})();
