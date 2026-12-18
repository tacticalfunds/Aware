// Local browser playback only. No uploads, microphone access or automatic sends.
function wireMediaReview() {
  const get=id=>document.getElementById(id);
  const dialog=get("mediaReview"), player=get("player"), picker=get("mediaInput");
  let file, url, generation=0;
  const say=text=>get("mediaInfo").textContent=text;
  const enable=on=>{
    get("grabFrame").disabled=get("sampleVideo").disabled=!on||!player.videoWidth;
    get("measureAudio").disabled=!on;
  };
  get("mediaBtn").onclick=()=>picker.click();
  get("mediaClose").onclick=()=>dialog.close();
  function release(){
    generation++;
    player.pause();
    player.removeAttribute("src");player.load();
    if(url)URL.revokeObjectURL(url);
    url=null;file=null;
    get("wave").hidden=get("addAudio").hidden=true;
    get("audioReport").textContent="";
  }
  dialog.onclose=()=>{
    if(!dialog.open)release();
  };
  picker.onchange=()=>{
    if(url)release();
    file=picker.files[0];
    if(!file)return;
    picker.value="";
    url=URL.createObjectURL(file);
    enable(false);dialog.showModal();say("Opening recording…");
    player.onloadeddata=()=>{
      if(!file)return;
      enable(true);
      say(file.name+" · "+player.duration.toFixed(2)+" s"+(player.videoWidth?" · "+player.videoWidth+" × "+player.videoHeight:""));
    };
    player.onerror=()=>{if(file)say("Your browser could not decode this format. Try MP4, WebM, WAV or MP3.")};
    player.src=url;
  };

  function seek(t) {
    if(Math.abs(player.currentTime-t)<.001&&player.readyState>=2)return Promise.resolve();
    return new Promise((resolve,reject)=>{
      function finish(){
        clearTimeout(timer);player.removeEventListener("seeked",finish);resolve();
      }
      const timer=setTimeout(()=>{
        player.removeEventListener("seeked",finish);reject(Error("Could not seek to the requested frame."));
      },8000);
      player.addEventListener("seeked",finish);
      player.currentTime=t;
    });
  }
  async function frames(multiple) {
    const id=generation;
    const room=MAX_ATTACHMENTS-state.attachedImages.length;
    if(!room)return say("The draft already contains six images.");
    player.pause();enable(false);
    const start=player.currentTime, n=multiple?Math.min(4,room):1, batch=[];
    try{
      for(let i=0;i<n;i++){
        if(multiple)await seek(player.duration*(i+.5)/n);
        if(generation!==id)return;
        const t=player.currentTime,canvas=document.createElement("canvas");
        const scale=Math.min(1,1920/Math.max(player.videoWidth,player.videoHeight));
        canvas.width=Math.round(player.videoWidth*scale);canvas.height=Math.round(player.videoHeight*scale);
        canvas.getContext("2d").drawImage(player,0,0,canvas.width,canvas.height);
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",.93));
        if(generation!==id)return;
        if(!blob)throw Error("No frame available.");
        batch.push(new File([blob],"Frame-"+t.toFixed(3)+"s.jpg",{type:"image/jpeg"}));
      }
      loadAttachments(batch);
      if(multiple)player.currentTime=start;
      say(n+" frame(s) added to draft with timestamps.");
    }catch(e){if(generation===id)say(e.message)}
    finally{if(generation===id)enable(true)}
  }
  get("grabFrame").onclick=()=>frames(false);
  get("sampleVideo").onclick=()=>frames(true);

  get("measureAudio").onclick=async()=>{
    const id=generation;
    if(file.size>128*1024*1024||player.duration>1200||!Number.isFinite(player.duration))
      return say("For local audio analysis use up to 20 minutes and 128 MiB.");
    enable(false);say("Measuring audio locally…");
    try{
      const decoder=new OfflineAudioContext(1,1,16000);
      const buffer=await decoder.decodeAudioData(await file.arrayBuffer());
      if(generation!==id)return;
      const canvas=get("wave"),g=canvas.getContext("2d");
      const peaks=new Float32Array(canvas.width);
      const power=new Float64Array(Math.ceil(buffer.duration));
      const samples=new Uint32Array(power.length);
      for(let c=0;c<buffer.numberOfChannels;c++){
        const channel=buffer.getChannelData(c);
        for(let i=0;i<channel.length;i++){
          const bin=Math.floor(i/channel.length*peaks.length),sec=Math.floor(i/buffer.sampleRate);
          peaks[bin]=Math.max(peaks[bin],Math.abs(channel[i]));
          power[sec]+=channel[i]*channel[i];samples[sec]++;
        }
      }
      const maximum=Math.max(...peaks);
      g.clearRect(0,0,canvas.width,canvas.height);
      g.fillStyle=getComputedStyle(document.documentElement).getPropertyValue("--accent");
      peaks.forEach((p,i)=>g.fillRect(i,60-58*p,1,Math.max(1,116*p)));
      const energy=power.map((v,i)=>v/Math.max(samples[i],1));
      const peakSecond=energy.indexOf(Math.max(...energy));
      const quiet=energy.filter(x=>x<.0001).length;
      get("audioReport").textContent="Audio measurements · "+buffer.duration.toFixed(2)+" seconds · "+buffer.numberOfChannels+
        " channel(s) · "+(maximum?"peak "+(20*Math.log10(maximum)).toFixed(1)+" dBFS · highest mean-square level in second starting at "+peakSecond+" s":"digital silence")+
        " · "+quiet+" of "+power.length+" one-second bins below −40 dBFS RMS. No speech transcript.";
      canvas.hidden=get("addAudio").hidden=false;
      canvas.title="Click to seek in the recording";
      canvas.onclick=e=>{player.currentTime=player.duration*e.offsetX/canvas.clientWidth};
      say("Audio measured at 16 kHz. Select a point on the waveform to seek.");
    }catch{if(generation===id)say("No decodable audio track. Try a separate WAV or MP3.")}
    finally{if(generation===id)enable(true)}
  };
  get("addAudio").onclick=()=>{
    get("chatInput").value=(get("chatInput").value+" "+get("audioReport").textContent).trim();
    dialog.close();
  };
}
