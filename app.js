import { DEFAULT_RULES, parseScript, midiToNoteName, velocityMatches, resolveVelocity, resolveTarget, normalizeSectionName, normalizeMemoryName } from './dsl.js';
import { PhraseLooper } from './looper.js';
import { parseMidiFile } from './midi-file.js';
import { loadRuleset, rulesetFromLocation, resolveRulesetAssetUrl } from './ruleset-loader.js';

const $=s=>document.querySelector(s);
const editor=$('#editor'),editorHighlight=$('#editorHighlight'),diagnostics=$('#diagnostics'),parseStatus=$('#parseStatus');
const inputLog=$('#inputLog'),outputLog=$('#outputLog'),heldNotesEl=$('#heldNotes'),ruleFired=$('#ruleFired');
const STORAGE='pianorules.v1',PREVIEW_OUTPUT='__browser_preview__';
const nameKey=s=>String(s||'').trim().toLowerCase();
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));

class BrowserPreviewSynth{
  constructor(){this.id=PREVIEW_OUTPUT;this.name='Browser preview piano';this.manufacturer='PianoRules';this.ctx=null;this.voices=new Map();}
  async ensure(){const AC=window.AudioContext||window.webkitAudioContext;if(!AC)return false;if(!this.ctx)this.ctx=new AC();if(this.ctx.state==='suspended')await this.ctx.resume();return true;}
  send(bytes){this.ensure().then(ok=>{if(!ok)return;const [status,d1=0,d2=0]=bytes,type=status&0xf0,ch=(status&15)+1;if(type===0x90&&d2>0)this.noteOn(d1,d2,ch);else if(type===0x80||(type===0x90&&d2===0))this.noteOff(d1,ch);else if(type===0xb0&&(d1===120||d1===123))this.allOff();});}
  noteOn(note,velocity,ch){this.noteOff(note,ch,true);const c=this.ctx,now=c.currentTime,f=440*Math.pow(2,(note-69)/12),master=c.createGain(),filter=c.createBiquadFilter();filter.type='lowpass';filter.frequency.setValueAtTime(Math.min(9000,2200+velocity*45),now);filter.Q.value=.6;master.gain.setValueAtTime(.0001,now);master.gain.exponentialRampToValueAtTime(Math.max(.005,(velocity/127)*.16),now+.008);master.gain.exponentialRampToValueAtTime(.0008,now+3.5);filter.connect(master);master.connect(c.destination);const o1=c.createOscillator(),o2=c.createOscillator(),g2=c.createGain();o1.type='triangle';o1.frequency.value=f;o2.type='sine';o2.frequency.value=f*2;g2.gain.value=.17;o1.connect(filter);o2.connect(g2);g2.connect(filter);o1.start();o2.start();this.voices.set(`${ch}:${note}`,{master,oscs:[o1,o2]});}
  noteOff(note,ch,fast=false){const key=`${ch}:${note}`,v=this.voices.get(key);if(!v||!this.ctx)return;const now=this.ctx.currentTime;try{v.master.gain.cancelScheduledValues(now);v.master.gain.setValueAtTime(Math.max(.0001,v.master.gain.value),now);v.master.gain.exponentialRampToValueAtTime(.0001,now+(fast ? 0.025 : 0.18));for(const o of v.oscs)o.stop(now+(fast ? 0.04 : 0.22));}catch{}this.voices.delete(key);}
  allOff(){for(const key of [...this.voices.keys()]){const [ch,note]=key.split(':').map(Number);this.noteOff(note,ch,true);}}
}
const previewSynth=new BrowserPreviewSynth();

const state={
  midi:null,inputSelection:'all',outputSelection:'',inputChannel:'all',outputChannel:1,
  running:false,rules:[],sequences:new Map(),sections:new Map(),sectionOrder:[],activeSectionName:'',sectionActivatedAt:0,
  held:new Set(),heldInputs:new Map(),inputHistory:[],openInputNotes:new Map(),timers:new Set(),activeAudio:new Set(),
  startedAt:0,likelyEchoes:new Map(),assets:new Map(),remoteAssets:new Map(),assetBaseUrl:'',assetUrls:new Map(),
  chordFire:new Map(),chordCaptures:new Map(),phraseStates:new Map(),loopers:new Map(),loopOutputs:new Set(),sequencePlaying:new Map(),whileStates:new Map(),
  memories:new Map(),ostinatoPositions:new Map(),engineGeneration:0,applyGeneration:0,appliedSource:'',
  rulesetRef:'',rulesetLabel:'',rulesetUrl:'',rulesetBaseUrl:'',rulesetAssetBaseUrl:''
};

function loadPrefs(){try{return JSON.parse(localStorage.getItem(STORAGE)||'{}');}catch{return {};}}
const prefs=loadPrefs();editor.value=prefs.rules||DEFAULT_RULES;$('#fullscreenPreference').checked=prefs.fullscreen!==false;$('#echoGuard').checked=prefs.echoGuard!==false;$('#echoGuardMs').value=prefs.echoGuardMs??100;state.inputSelection=prefs.inputSelection||'all';state.outputSelection=prefs.outputSelection||'';state.inputChannel=prefs.inputChannel||'all';state.outputChannel=prefs.outputChannel||1;
function savePrefs(){const previous=loadPrefs();localStorage.setItem(STORAGE,JSON.stringify({rules:state.rulesetRef?(previous.rules||DEFAULT_RULES):editor.value,fullscreen:$('#fullscreenPreference').checked,echoGuard:$('#echoGuard').checked,echoGuardMs:Number($('#echoGuardMs').value)||0,inputSelection:state.inputSelection,outputSelection:state.outputSelection,inputChannel:state.inputChannel,outputChannel:state.outputChannel,inputSignature:getPortSignature(findInput(state.inputSelection)),outputSignature:getPortSignature(findOutput(state.outputSelection))}));}
function updateEditorState(){syncEditorHighlight();if(state.running&&editor.value!==state.appliedSource){parseStatus.textContent='changes pending · click Apply changes';$('#runButton').textContent='Apply changes';}}
editor.addEventListener('input',()=>{savePrefs();updateEditorState();});editor.addEventListener('scroll',syncEditorScroll);['fullscreenPreference','echoGuard','echoGuardMs'].forEach(id=>$('#'+id).addEventListener('change',savePrefs));
for(let i=1;i<=16;i++){$('#inputChannel').insertAdjacentHTML('beforeend',`<option value="${i}">${i}</option>`);$('#outputChannel').insertAdjacentHTML('beforeend',`<option value="${i}">${i}</option>`);}$('#inputChannel').value=state.inputChannel;$('#outputChannel').value=String(state.outputChannel);

function getPortSignature(p){return p?`${p.manufacturer||''}|${p.name||''}`:'';}
function findInput(id){return id==='all'?null:state.midi?.inputs.get(id);}
function findOutput(id){return id==='all'||id===PREVIEW_OUTPUT?null:state.midi?.outputs.get(id);}
function findBySignature(map,sig){if(!sig)return null;return[...map.values()].find(p=>getPortSignature(p)===sig);}
async function requestMidi(){if(!navigator.requestMIDIAccess)throw new Error('This browser does not expose Web MIDI. Use a Web-MIDI-capable desktop browser (Chrome/Edge are the safest choice).');state.midi=await navigator.requestMIDIAccess({sysex:false});state.midi.onstatechange=()=>refreshPorts();refreshPorts(true);await loadAssets();}
function refreshPorts(first=false){if(!state.midi)return;const inSel=$('#inputSelect'),outSel=$('#outputSelect');inSel.innerHTML='<option value="all">All MIDI inputs</option>';outSel.innerHTML='<option value="">No MIDI output</option><option value="__browser_preview__">Browser preview piano (built-in)</option><option value="all">All hardware MIDI outputs</option>';for(const p of state.midi.inputs.values())inSel.add(new Option(`${p.name}${p.manufacturer?` — ${p.manufacturer}`:''}`,p.id));for(const p of state.midi.outputs.values())outSel.add(new Option(`${p.name}${p.manufacturer?` — ${p.manufacturer}`:''}`,p.id));if(first){if(state.inputSelection!=='all'&&!state.midi.inputs.has(state.inputSelection)){const p=findBySignature(state.midi.inputs,prefs.inputSignature);state.inputSelection=p?p.id:'all';}if(state.outputSelection&&state.outputSelection!==PREVIEW_OUTPUT&&state.outputSelection!=='all'&&!state.midi.outputs.has(state.outputSelection)){const p=findBySignature(state.midi.outputs,prefs.outputSignature);state.outputSelection=p?p.id:'';}if(!state.outputSelection){if(state.midi.outputs.size===1)state.outputSelection=[...state.midi.outputs.keys()][0];else if(state.midi.outputs.size===0)state.outputSelection=PREVIEW_OUTPUT;}}if(![...inSel.options].some(o=>o.value===state.inputSelection))state.inputSelection='all';if(![...outSel.options].some(o=>o.value===state.outputSelection))state.outputSelection=PREVIEW_OUTPUT;inSel.value=state.inputSelection;outSel.value=state.outputSelection;attachInputListeners();updateDeviceLabels();savePrefs();$('#midiDot').classList.toggle('on',state.midi.inputs.size>0||state.midi.outputs.size>0);$('#midiFooter').textContent=`${state.midi.inputs.size} MIDI input${state.midi.inputs.size===1?'':'s'} · ${state.midi.outputs.size} hardware output${state.midi.outputs.size===1?'':'s'} · browser preview available`;}
function attachInputListeners(){if(!state.midi)return;for(const p of state.midi.inputs.values())p.onmidimessage=null;for(const p of state.midi.inputs.values())if(state.inputSelection==='all'||p.id===state.inputSelection)p.onmidimessage=e=>handleMidi(e,p);}
function selectedOutputs(){if(state.outputSelection===PREVIEW_OUTPUT)return[previewSynth];if(!state.midi)return[];if(state.outputSelection==='all')return[...state.midi.outputs.values()];const p=state.midi.outputs.get(state.outputSelection);return p?[p]:[];}
function updateDeviceLabels(){const ins=state.inputSelection==='all'?'all inputs':findInput(state.inputSelection)?.name||'no device';let outs='no output';if(state.outputSelection===PREVIEW_OUTPUT)outs='browser preview piano';else if(state.outputSelection==='all')outs='all hardware outputs';else outs=findOutput(state.outputSelection)?.name||'no output';$('#inputDeviceLabel').textContent=ins;$('#outputDeviceLabel').textContent=outs;}
$('#inputSelect').addEventListener('change',e=>{state.inputSelection=e.target.value;attachInputListeners();updateDeviceLabels();savePrefs();});$('#outputSelect').addEventListener('change',async e=>{if(state.loopers.size){clearLoopOutputs();sendAllNotesOff();}state.outputSelection=e.target.value;if(state.outputSelection===PREVIEW_OUTPUT)await previewSynth.ensure();updateDeviceLabels();savePrefs();});$('#inputChannel').addEventListener('change',e=>{state.inputChannel=e.target.value;savePrefs();});$('#outputChannel').addEventListener('change',e=>{state.outputChannel=Number(e.target.value);savePrefs();});$('#refreshMidiButton').addEventListener('click',()=>refreshPorts());

function timeLabel(){if(!state.startedAt)return'--:--.---';const ms=performance.now()-state.startedAt,m=Math.floor(ms/60000),s=Math.floor(ms/1000)%60,x=Math.floor(ms)%1000;return`${String(m).padStart(2,'0')}:${String(s).padStart(2,'0')}.${String(x).padStart(3,'0')}`;}setInterval(()=>$('#clock').textContent=timeLabel(),30);
function log(el,text){const row=document.createElement('div');row.className='log-row';row.innerHTML=`<span class="time">${timeLabel()}</span><span></span>`;row.lastElementChild.textContent=text;el.prepend(row);while(el.children.length>120)el.lastElementChild.remove();}
function setHeld(){const notes=[...new Set([...state.heldInputs.values()].map(x=>x.note))].sort((a,b)=>a-b);state.held=new Set(notes);heldNotesEl.innerHTML=notes.map(n=>`<span class="chip">${midiToNoteName(n)}</span>`).join('');}
function updateMemoryUI(){const el=$('#memoryStatus');if(!el)return;const parts=[...state.memories.values()].map(m=>`${m.name}: ${memoryNotes(m).map(midiToNoteName).join(' ')||'—'}`);for(const loop of state.loopers.values())parts.push(`Looper · ${loop.layers}/${loop.limit} layers · ${(loop.period/1000).toFixed(3)}s`);el.textContent=parts.length?parts.join(' · '):'no musical memory';}
function markLikelyEcho(note,channel,phase='on',at=performance.now()){
  const key=`${channel}:${note}:${phase}`,now=performance.now();
  // Keep the previous strike while a future one is queued on a MIDI port.
  const times=(state.likelyEchoes.get(key)||[]).filter(t=>now-t<=1000);
  times.push(Math.max(now,at));
  state.likelyEchoes.set(key,times);
}
function isLikelyEcho(note,channel,phase='on'){
  if(!$('#echoGuard').checked)return false;
  const now=performance.now(),windowMs=Number($('#echoGuardMs').value||100);
  const times=state.likelyEchoes.get(`${channel}:${note}:${phase}`);
  return times?.some(t=>t<=now&&now-t<=windowMs)??false;
}
function captureInputNote(note,velocity,channel,now){const rec={note,velocity,channel,time:now,offset:0,duration:180,offTime:null};state.inputHistory.push(rec);if(state.inputHistory.length>2048)state.inputHistory.splice(0,state.inputHistory.length-2048);const key=`${channel}:${note}`,stack=state.openInputNotes.get(key)||[];stack.push(rec);state.openInputNotes.set(key,stack);return rec;}
function releaseCapturedInput(note,channel,now){const key=`${channel}:${note}`,stack=state.openInputNotes.get(key);if(!stack?.length)return;const rec=stack.shift();rec.offTime=now;rec.duration=Math.max(10,now-rec.time);if(!stack.length)state.openInputNotes.delete(key);}

// MIDI system messages have no channel and may contain only a status byte.
// Keep repetitive housekeeping out of the performance log unless ?debug=1.
const MIDI_DEBUG=new URLSearchParams(window.location.search).get('debug')==='1';
const MIDI_SYSTEM_NAMES={
  0xf0:'System Exclusive',0xf1:'MIDI Time Code Quarter Frame',
  0xf2:'Song Position Pointer',0xf3:'Song Select',
  0xf4:'Reserved system message',0xf5:'Reserved system message',
  0xf6:'Tune Request',0xf7:'End of System Exclusive',
  0xf8:'MIDI Clock',0xf9:'Reserved real-time message',
  0xfa:'Start',0xfb:'Continue',0xfc:'Stop',
  0xfd:'Reserved real-time message',0xfe:'Active Sensing',0xff:'System Reset'
};
const MIDI_MONITOR_NOISE=new Set([0xf1,0xf4,0xf5,0xf8,0xf9,0xfd,0xfe]);
function midiHex(data){return Array.from(data,b=>Number.isInteger(b)&&b>=0&&b<=255?b.toString(16).padStart(2,'0').toUpperCase():'??').join(' ');}
function logMidiInput(data,text){log(inputLog,MIDI_DEBUG?`${text}  [${midiHex(data)}]`:text);}
function inputTime(event){
  const now=performance.now();
  return event.timeStamp>0 && event.timeStamp<=now ? event.timeStamp : now;
}
function handleMidi(event,port){
  const data=event.data;
  if(!data?.length)return;
  const[status,d1,d2]=data;
  if(!Number.isInteger(status)||status<0x80||status>0xff){
    if(MIDI_DEBUG)log(inputLog,`Invalid MIDI message  [${midiHex(data)}]`);
    return;
  }
  if(status>=0xf0){
    // Transport/reset events remain visible; sensing/clock/reserved traffic
    // is debug-only. None of these messages enters the musical rule engine.
    if(MIDI_DEBUG||!MIDI_MONITOR_NOISE.has(status))
      log(inputLog,`${MIDI_SYSTEM_NAMES[status]}  [${midiHex(data)}]`);
    return;
  }
  const type=status&0xf0,channel=(status&0x0f)+1;
  const expectedLength=(type===0xc0||type===0xd0)?2:3;
  if(data.length!==expectedLength||Array.from(data).slice(1).some(b=>!Number.isInteger(b)||b<0||b>127)){
    if(MIDI_DEBUG)log(inputLog,`Invalid/incomplete MIDI message  [${midiHex(data)}]`);
    return;
  }
if(state.inputChannel!=='all'&&Number(state.inputChannel)!==channel)return;if(type===0x90&&d2>0){const echo=isLikelyEcho(d1,channel,'on');$('#inputHero').textContent=midiToNoteName(d1);$('#inputVelocity').textContent=`velocity ${d2} · ch ${channel}`;logMidiInput(data,`${midiToNoteName(d1)}  vel ${d2}  ch ${channel}${echo?'  [echo ignored]':''}`);if(echo)return;const now=inputTime(event),ctx=captureInputNote(d1,d2,channel,now);state.heldInputs.set(`${channel}:${d1}`,ctx);setHeld();if(state.running){processNote(ctx);refreshWhileRules(ctx);}}else if(type===0x80||(type===0x90&&d2===0)){const echo=isLikelyEcho(d1,channel,'off');logMidiInput(data,`${midiToNoteName(d1)} off  ch ${channel}${echo?'  [echo ignored]':''}`);if(echo)return;const now=inputTime(event);releaseCapturedInput(d1,channel,now);state.heldInputs.delete(`${channel}:${d1}`);setHeld();if(state.running)refreshWhileRules();}else if(type===0xb0)logMidiInput(data,`CC ${d1} = ${d2}  ch ${channel}`);else if(type===0xa0)logMidiInput(data,`Polyphonic pressure ${midiToNoteName(d1)} = ${d2}  ch ${channel}`);else if(type===0xc0)logMidiInput(data,`Program Change ${d1}  ch ${channel}`);else if(type===0xd0)logMidiInput(data,`Channel pressure ${d1}  ch ${channel}`);else if(type===0xe0)logMidiInput(data,`Pitch Bend ${(d2<<7)|d1}  ch ${channel}`);
}

function processNote(ctx){const{note,velocity,channel,time:now}=ctx;for(const rule of state.rules){const tr=rule.trigger;if(tr.kind==='note'&&(tr.any||tr.note===note)&&velocityMatches(tr.velocity,velocity))fireRule(rule,ctx);if(tr.kind==='chord'){const recent=state.inputHistory.filter(x=>now-x.time<=tr.within),found=tr.notes.map(n=>[...recent].reverse().find(x=>x.note===n));if(found.every(Boolean)&&found.every(x=>velocityMatches(tr.velocity,x.velocity))){const last=state.chordFire.get(rule.id)||0;if(now-last>tr.within){state.chordFire.set(rule.id,now);fireRule(rule,{...ctx,chord:found});}}}if(tr.kind==='chordPlayed')queueChordCapture(rule,ctx);if(tr.kind==='phraseEnd')queuePhraseEnd(rule,ctx);}}
function queueChordCapture(rule,ctx){const tr=rule.trigger,key=rule.id;let cap=state.chordCaptures.get(key);if(!cap||ctx.time-cap.lastTime>tr.within)cap={events:[],lastTime:ctx.time,timer:null};cap.events.push(ctx);cap.lastTime=ctx.time;if(cap.timer){clearTimeout(cap.timer);state.timers.delete(cap.timer);}const generation=state.engineGeneration;cap.timer=schedule(()=>{const latest=cap.lastTime,uniq=new Map();for(const e of cap.events.filter(x=>latest-x.time<=tr.within))uniq.set(e.note,e);const chord=[...uniq.values()].sort((a,b)=>a.note-b.note);state.chordCaptures.delete(key);if(chord.length>=tr.minNotes&&chord.length<=tr.maxNotes&&chord.every(e=>velocityMatches(tr.velocity,e.velocity))){const last=chord[chord.length-1];fireRule(rule,{...last,chord},generation);}},tr.within,generation);state.chordCaptures.set(key,cap);}
function queuePhraseEnd(rule,ctx){
  const tr=rule.trigger, manual=tr.endNote!=null;
  // Do not keep recording an unbounded solo after the last overdub.
  if(rule.actions.every(a=>a.kind==='wait'||(a.kind==='overdub'&&state.loopers.get(a)?.layers>=a.limit)))return;
  const ps=state.phraseStates.get(rule.id)||{events:[],timer:null};
  state.phraseStates.set(rule.id,ps);
  const generation=state.engineGeneration;
  function finish(closedAt){
    const events=ps.events.splice(0);
    ps.timer=null;
    if(!events.length)return;
    const phrase=events.map(e=>({...e,offset:e.time-events[0].time}));
    fireRule(rule,{...events.at(-1),phrase,closedAt,manual},generation);
  }
  if(manual && ctx.note===tr.endNote){
    finish(ctx.time);
    return;
  }
  ps.events.push(ctx);
  if(manual)return;
  if(ps.timer!=null){clearTimeout(ps.timer);state.timers.delete(ps.timer);}
  const deadline=ctx.time+tr.silence;
  ps.timer=schedule(()=>finish(deadline),deadline-performance.now(),generation);
}

function whileConditionContext(trigger,preferredCtx=null){if(trigger.kind==='whileNote'){const candidates=[...state.heldInputs.values()].filter(x=>x.time>=state.sectionActivatedAt&&(trigger.any||x.note===trigger.note)&&velocityMatches(trigger.velocity,x.velocity));if(!candidates.length)return null;if(preferredCtx&&preferredCtx.time>=state.sectionActivatedAt&&candidates.some(x=>x.note===preferredCtx.note&&x.channel===preferredCtx.channel))return preferredCtx;return candidates.at(-1);}if(trigger.kind==='whileSequence'){const active=state.sequencePlaying.get(nameKey(trigger.name));return active?.count>0?active.ctx:null;}if(trigger.kind==='whileMemory'){const rec=getMemory(trigger.name);if(!rec||!memoryNotes(rec).length)return null;return rec.context||preferredCtx||{note:memoryNotes(rec)[0],velocity:64,channel:state.outputChannel};}return null;}
function whileGuard(ruleId,epoch){return()=>{const ws=state.whileStates.get(ruleId);return!!ws?.active&&ws.epoch===epoch;};}
function refreshWhileRules(preferredCtx=null){if(!state.running)return;const generation=state.engineGeneration;for(const rule of state.rules){const tr=rule.trigger;if(!['whileNote','whileSequence','whileMemory'].includes(tr.kind))continue;const ctx=whileConditionContext(tr,preferredCtx);let ws=state.whileStates.get(rule.id);if(!ws){ws={active:false,epoch:0,ctx:null};state.whileStates.set(rule.id,ws);}if(ctx&&!ws.active){ws.active=true;ws.epoch++;ws.ctx=ctx;const epoch=ws.epoch,guard=whileGuard(rule.id,epoch);fireRule(rule,ctx,generation,guard);if(tr.every)recurringWhile(rule,tr.every,generation,epoch);if(tr.everyRandom)recurringWhileRandom(rule,tr.everyRandom.min,tr.everyRandom.max,generation,epoch);}else if(ctx&&ws.active)ws.ctx=ctx;else if(!ctx&&ws.active){ws.active=false;ws.epoch++;ws.ctx=null;}}}
function recurringWhile(rule,interval,generation,epoch){const guard=whileGuard(rule.id,epoch);schedule(()=>{const ws=state.whileStates.get(rule.id);if(!ws?.ctx)return;fireRule(rule,ws.ctx,generation,guard);recurringWhile(rule,interval,generation,epoch);},interval,generation,guard);}
function recurringWhileRandom(rule,min,max,generation,epoch){const guard=whileGuard(rule.id,epoch),lo=Math.min(min,max),hi=Math.max(min,max),delay=lo+Math.random()*(hi-lo);schedule(()=>{const ws=state.whileStates.get(rule.id);if(!ws?.ctx)return;fireRule(rule,ws.ctx,generation,guard);recurringWhileRandom(rule,min,max,generation,epoch);},delay,generation,guard);}
function beginSequenceState(name,ctx,generation){if(!state.running||state.engineGeneration!==generation)return;const key=nameKey(name),current=state.sequencePlaying.get(key)||{count:0,ctx};current.count++;current.ctx=ctx;state.sequencePlaying.set(key,current);refreshWhileRules(ctx);}
function endSequenceState(name,generation){if(state.engineGeneration!==generation)return;const key=nameKey(name),current=state.sequencePlaying.get(key);if(!current)return;current.count=Math.max(0,current.count-1);if(current.count===0)state.sequencePlaying.delete(key);else state.sequencePlaying.set(key,current);refreshWhileRules();}

function addTimer(id){state.timers.add(id);return id;}function schedule(fn,ms,generation=state.engineGeneration,guard=null){const id=setTimeout(()=>{state.timers.delete(id);if(state.running&&state.engineGeneration===generation&&(!guard||guard()))fn();},Math.max(0,ms));return addTimer(id);}function clearTimers(){stopLoopers();for(const id of state.timers)clearTimeout(id);state.timers.clear();state.chordCaptures.clear();for(const ps of state.phraseStates.values())ps.timer=null;state.phraseStates.clear();}function stopActiveAudio(){for(const a of state.activeAudio){try{a.pause();a.currentTime=0;}catch{}}state.activeAudio.clear();}function sendAllNotesOff(){for(let ch=1;ch<=16;ch++){sendBytes([0xb0+(ch-1),123,0]);sendBytes([0xb0+(ch-1),120,0]);}previewSynth.allOff();}

function findSection(name){return state.sections.get(normalizeSectionName(name));}
function clearMusicalMemory(){state.memories.clear();state.ostinatoPositions.clear();updateMemoryUI();}
function activateSection(name,reason=''){const section=findSection(name);if(!section){log(outputLog,`unknown section ${name}`);return false;}state.engineGeneration++;clearTimers();stopActiveAudio();sendAllNotesOff();state.sequencePlaying.clear();state.whileStates.clear();state.chordFire.clear();state.inputHistory=[];state.openInputNotes.clear();clearMusicalMemory();state.activeSectionName=section.name;state.rules=section.rules;state.sequences=new Map([...section.sequences.entries()].map(([key,seq])=>[key,seq.actions]));state.startedAt=performance.now();state.sectionActivatedAt=state.startedAt;updateActiveSectionUI();const generation=state.engineGeneration;for(const rule of state.rules){const tr=rule.trigger;if(tr.kind==='after')schedule(()=>fireRule(rule,{note:60,velocity:64,channel:state.outputChannel},generation),tr.delay,generation);if(tr.kind==='every')recurring(rule,tr.interval,tr.interval,generation);if(tr.kind==='everyRandom')recurringRandom(rule,tr.min,tr.max,generation);}refreshWhileRules();parseStatus.textContent=`${section.name} · ${state.rules.length} rules · ${state.sequences.size} sequences`;ruleFired.textContent=`section “${section.name}” active — waiting for a trigger…`;if(reason)log(outputLog,`section → ${section.name}  [${reason}]`);return true;}
function updateActiveSectionUI(){const label=state.activeSectionName||'—';$('#activeSectionBadge').textContent=`section ${label}`;syncEditorHighlight();}

async function startEngine(preferredSection=''){const source=editor.value,applyGeneration=++state.applyGeneration;savePrefs();const parsed=parseScript(source);diagnostics.innerHTML=parsed.errors.map(e=>`<div>${escapeHtml(e)}</div>`).join('');panic(true);state.rules=[];state.sequences=new Map();state.sections=new Map();state.sectionOrder=[];state.activeSectionName='';state.remoteAssets.clear();if(parsed.errors.length){parseStatus.textContent=`${parsed.errors.length} error${parsed.errors.length>1?'s':''} · rules stopped`;$('#runButton').textContent='Fix & run rules';ruleFired.textContent='rules not running — fix the errors above';updateActiveSectionUI();return false;}const runButton=$('#runButton');runButton.disabled=true;runButton.textContent='Loading assets…';parseStatus.textContent='preloading referenced assets…';const assetErrors=await preloadReferencedAssets(parsed,state.rulesetBaseUrl);if(applyGeneration!==state.applyGeneration)return false;runButton.disabled=false;if(assetErrors.length){diagnostics.innerHTML=assetErrors.map(e=>`<div>${escapeHtml(e)}</div>`).join('');parseStatus.textContent=`${assetErrors.length} asset error${assetErrors.length>1?'s':''} · rules stopped`;runButton.textContent='Retry assets & run';ruleFired.textContent='rules not running — referenced assets are not ready';updateActiveSectionUI();return false;}state.sections=parsed.sections;state.sectionOrder=parsed.sectionOrder;state.assetBaseUrl=parsed.assetBaseUrl||'';state.assetUrls=new Map(parsed.assetUrls);state.appliedSource=source;state.running=true;$('#engineStatus').textContent='running';$('#engineStatus').className='status running';runButton.textContent='Restart rules';const first=preferredSection&&findSection(preferredSection)?findSection(preferredSection).name:(state.sectionOrder[0]||'Main');activateSection(first);return true;}
function recurring(rule,first,interval,generation=state.engineGeneration){schedule(()=>{fireRule(rule,{note:60,velocity:64,channel:state.outputChannel},generation);recurring(rule,interval,interval,generation);},first,generation);}function recurringRandom(rule,min,max,generation=state.engineGeneration){const delay=min+Math.random()*(max-min);schedule(()=>{fireRule(rule,{note:60,velocity:64,channel:state.outputChannel},generation);recurringRandom(rule,min,max,generation);},delay,generation);}
async function fireRule(rule,ctx,generation=state.engineGeneration,guard=null){if(!state.running||state.engineGeneration!==generation||(guard&&!guard()))return;ruleFired.textContent=`${state.activeSectionName} · line ${rule.line}: ${describeTrigger(rule.trigger)}`;let cursor=0;for(const action of rule.actions){if(action.kind==='wait'){cursor+=action.duration;continue;}executeAction(action,ctx,cursor,generation,guard);}}
function describeTrigger(t){if(t.kind==='note')return t.any?'any note':midiToNoteName(t.note);if(t.kind==='chord')return`chord ${t.notes.map(midiToNoteName).join(' ')}`;if(t.kind==='chordPlayed')return`any chord (${t.minNotes}–${t.maxNotes} notes)`;if(t.kind==='phraseEnd')return t.endNote!=null?`phrase end · ${midiToNoteName(t.endNote)}`:`phrase end · ${t.silence}ms silence`;if(t.kind==='after')return`after start ${t.delay}ms`;if(t.kind==='every')return`every ${t.interval}ms`;if(t.kind==='everyRandom')return`random timer ${t.min}–${t.max}ms`;if(t.kind==='whileNote')return`while ${t.any?'any note':midiToNoteName(t.note)} is down${t.every?` · every ${t.every}ms`:''}`;if(t.kind==='whileSequence')return`while sequence ${t.name} is playing${t.every?` · every ${t.every}ms`:''}`;if(t.kind==='whileMemory')return`while ${t.name} exists${t.every?` · every ${t.every}ms`:''}`;return t.kind;}
function noteActionDuration(action){let interval=action.every||0,lastStart=action.after||0;for(let i=1;i<action.repeat;i++){lastStart+=interval;interval*=action.accelerate||1;}return lastStart+(action.duration||0);}function sequenceDuration(name,stack=[]){const key=nameKey(name);if(stack.includes(key))return 0;const actions=state.sequences.get(key);if(!actions)return 0;let cursor=0,maxEnd=0;for(const action of actions){if(action.kind==='wait'){cursor+=action.duration;maxEnd=Math.max(maxEnd,cursor);continue;}let end=cursor;if(action.kind==='notes'||action.kind==='memoryNote')end+=noteActionDuration(action);else if(action.kind==='sequence')end+=sequenceDuration(action.name,[...stack,key]);else if(action.kind==='memoryPlayback'&&!action.loop)end+=memoryPlaybackDuration(action);else if(action.kind==='midi')end+=action.after+1;else end+=1;maxEnd=Math.max(maxEnd,end);}return Math.max(1,maxEnd);}

function getMemory(name){const key=normalizeMemoryName(name),rec=state.memories.get(key);if(!rec)return null;if(rec.morph&&performance.now()-rec.morph.start>=rec.morph.duration){rec.notes=[...rec.morph.to];rec.events=eventsFromNotes(rec.notes,rec.context);delete rec.morph;}return rec;}
function memoryNotes(rec){if(!rec)return[];if(rec.morph){const p=clamp((performance.now()-rec.morph.start)/rec.morph.duration,0,1);return Math.random()<p?[...rec.morph.to]:[...rec.morph.from];}return [...(rec.notes||[])];}
function eventsFromNotes(notes,ctx={}){return notes.map(n=>({note:n,velocity:ctx?.velocity??64,channel:ctx?.channel??state.outputChannel,offset:0,duration:220}));}
function setMemory(name,{type='notes',notes=[],events=[],context=null,morph=null}){const clean=String(name).trim(),key=normalizeMemoryName(clean),uniq=[...new Set(notes)].sort((a,b)=>a-b);const rec={name:clean,type,notes:uniq,events:events.length?events.map(e=>({...e})):eventsFromNotes(uniq,context),context,morph};state.memories.set(key,rec);updateMemoryUI();refreshWhileRules(context);log(outputLog,`remembered ${clean}: ${uniq.map(midiToNoteName).join(' ')}`);return rec;}
function clearMemory(name){const key=normalizeMemoryName(name),rec=state.memories.get(key);state.memories.delete(key);for(const posKey of [...state.ostinatoPositions.keys()])if(posKey.endsWith(`:${key}`))state.ostinatoPositions.delete(posKey);updateMemoryUI();refreshWhileRules();if(rec)log(outputLog,`cleared memory ${rec.name}`);}
function contextChord(ctx){if(ctx?.chord?.length)return ctx.chord;const held=[...state.heldInputs.values()];return held.length?held:[ctx].filter(Boolean);}
function rememberChord(name,ctx){const chord=contextChord(ctx),byNote=new Map();for(const e of chord)if(e?.note!=null)byNote.set(e.note,e);const notes=[...byNote.keys()].sort((a,b)=>a-b);if(!notes.length){log(outputLog,`cannot remember ${name}: no chord in this trigger`);return;}const events=notes.map(note=>{const e=byNote.get(note)||{};return {note,velocity:e.velocity??ctx?.velocity??64,channel:e.channel??ctx?.channel??state.outputChannel,offset:0,duration:e.duration||220};});setMemory(name,{type:'harmony',notes,events,context:ctx});}
function morphChord(name,ctx,duration){const chord=contextChord(ctx),to=[...new Set(chord.map(e=>e.note))].sort((a,b)=>a-b);if(!to.length)return;const existing=getMemory(name);if(!existing){setMemory(name,{type:'harmony',notes:to,context:ctx});return;}const from=memoryNotes(existing);existing.context=ctx;existing.morph={from,to,start:performance.now(),duration};updateMemoryUI();refreshWhileRules(ctx);log(outputLog,`morph ${name} → ${to.map(midiToNoteName).join(' ')} over ${Math.round(duration)}ms`);}
function rememberLast(name,count,ctx){const recent=state.inputHistory.filter(e=>e.time>=state.sectionActivatedAt).slice(-count);if(!recent.length)return;const first=recent[0].time,events=recent.map(e=>({...e,offset:e.time-first,duration:e.duration||180}));setMemory(name,{type:'motif',notes:events.map(e=>e.note),events,context:ctx});}
function rememberPhrase(name,ctx){const phrase=ctx?.phrase;if(!phrase?.length){log(outputLog,`cannot remember ${name}: this trigger has no phrase`);return;}setMemory(name,{type:'phrase',notes:phrase.map(e=>e.note),events:phrase.map(e=>({...e,duration:e.duration||180})),context:ctx});}
function chooseMemoryBase(action,rec){const notes=memoryNotes(rec);if(!notes.length)return null;if(action.mode==='random')return notes[Math.floor(Math.random()*notes.length)];const pattern=action.pattern?.length?action.pattern:Array.from({length:notes.length},(_,i)=>i+1),key=`${state.activeSectionName}:${action.line}:${normalizeMemoryName(action.memory)}`,pos=state.ostinatoPositions.get(key)||0,index=(pattern[pos%pattern.length]-1)%notes.length;state.ostinatoPositions.set(key,pos+1);return notes[index];}
function applyMemoryPitchModifiers(note,action){let n=note;if(action.octave){if(action.octave.type==='fixed')n+=action.octave.value*12;else{const lo=Math.min(action.octave.min,action.octave.max),hi=Math.max(action.octave.min,action.octave.max),oct=lo+Math.floor(Math.random()*(hi-lo+1));n+=oct*12;}}if(action.range){const pc=((n%12)+12)%12,cands=[];for(let x=action.range.min;x<=action.range.max;x++)if(x%12===pc)cands.push(x);if(cands.length)n=action.mode==='random'?cands[Math.floor(Math.random()*cands.length)]:cands.reduce((a,b)=>Math.abs(b-n)<Math.abs(a-n)?b:a,cands[0]);else n=clamp(n,action.range.min,action.range.max);}return clamp(Math.round(n),0,127);}
function memoryVelocity(rec,note,ctx){const ev=[...(rec.events||[])].reverse().find(e=>e.note===note);return ev?.velocity??ctx?.velocity??64;}
function memoryPlaybackEvents(action){const rec=getMemory(action.memory);if(!rec?.events?.length)return[];let events=rec.events.map(e=>({...e}));if(action.backwards){const total=Math.max(...events.map(e=>(e.offset||0)+(e.duration||180)));events=events.map(e=>({...e,offset:Math.max(0,total-((e.offset||0)+(e.duration||180)))})).reverse();}const factor=action.timing.type==='random'?action.timing.min+Math.random()*(action.timing.max-action.timing.min):action.timing.factor;return events.map(e=>({...e,offset:(e.offset||0)*factor,duration:Math.max(20,(e.duration||180)*factor),note:clamp(e.note+action.transpose,0,127),velocity:clamp(Math.round((e.velocity||64)*action.velocityFactor),1,127)}));}
function memoryPlaybackDuration(action){const ev=memoryPlaybackEvents(action);return ev.length?Math.max(...ev.map(e=>e.offset+e.duration)):1;}
function playMemoryOnce(action,baseDelay,generation,guard){const events=memoryPlaybackEvents(action);if(!events.length){log(outputLog,`memory ${action.memory} is empty`);return 1;}for(const e of events)schedule(()=>sendNote(e.note,e.velocity,action.channel||e.channel||state.outputChannel,e.duration),baseDelay+(action.after||0)+e.offset,generation,guard);return Math.max(...events.map(e=>e.offset+e.duration));}
function startMemoryLoop(action,baseDelay,generation,guard){const cycle=()=>{if(!state.running||state.engineGeneration!==generation||(guard&&!guard()))return;const dur=playMemoryOnce({...action,loop:false},0,generation,guard),delay=action.loopEvery||dur;schedule(cycle,Math.max(20,delay),generation,guard);};schedule(cycle,baseDelay+(action.after||0),generation,guard);}

function clearLoopOutputs(){
  const now=performance.now();
  for(const [key,times] of state.likelyEchoes)state.likelyEchoes.set(key,times.filter(t=>t<=now));
  for(const port of state.loopOutputs){
    // Cancel timestamped sends before the engine's All Notes Off.
    try{port.clear?.();}catch{} // device disconnected
  }
  state.loopOutputs.clear();
}
function stopLoopers(){
  clearLoopOutputs();
  if(state.loopers.size){
    state.loopers.clear();
    updateMemoryUI();
  }
}
function emitLoopEvent({time,note,channel,velocity}){
  const on=velocity>0, bytes=[(on?0x90:0x80)+(channel-1),note,velocity];
  const outputs=selectedOutputs();
  if(outputs.some(port=>port!==previewSynth))markLikelyEcho(note,channel,on?'on':'off',time);
  for(const port of outputs){
    if(port===previewSynth)continue;
    state.loopOutputs.add(port);
    port.send(bytes,time);
  }
  // The preview and monitor run at the event time, not the lookahead time.
  schedule(()=>{
    if(outputs.includes(previewSynth)&&state.outputSelection===PREVIEW_OUTPUT)previewSynth.send(bytes);
    if(!on)return;
    $('#outputHero').textContent=midiToNoteName(note);
    $('#outputVelocity').textContent=`velocity ${velocity} · ch ${channel}`;
    log(outputLog,`${midiToNoteName(note)}  vel ${velocity}  ch ${channel}  [loop]`);
  },time-performance.now());
}
function pumpLooper(loop){
  const now=performance.now();
  const {events,next}=loop.advance(now,now+25);
  for(const event of events)emitLoopEvent(event);
  // Wake just before the next deadline, even when the previous timer was late.
  loop.timer=schedule(()=>pumpLooper(loop),Math.max(1,next-performance.now()-15));
}
function overdub(action,ctx,delay){
  const loop=state.loopers.get(action)||new PhraseLooper(action);
  if(!loop.add(ctx.phrase,ctx.closedAt,ctx.manual,delay))return;
  state.loopers.set(action,loop);
  if(loop.timer!=null){clearTimeout(loop.timer);state.timers.delete(loop.timer);}
  pumpLooper(loop);
  updateMemoryUI();
  log(outputLog,`Looper · layer ${loop.layers}/${loop.limit} · ${loop.period.toFixed(1)}ms`);
}

function executeAction(action,ctx,baseDelay=0,generation=state.engineGeneration,guard=null){
  if(action.kind==='panic'){schedule(()=>panic(false),baseDelay,generation,guard);return;}
  if(action.kind==='section'){schedule(()=>activateSection(action.name,`line ${action.line}`),baseDelay,generation,guard);return;}
  if(action.kind==='rememberChord'){schedule(()=>rememberChord(action.name,ctx),baseDelay,generation,guard);return;}
  if(action.kind==='morphChord'){schedule(()=>morphChord(action.name,ctx,action.duration),baseDelay,generation,guard);return;}
  if(action.kind==='rememberLast'){schedule(()=>rememberLast(action.name,action.count,ctx),baseDelay,generation,guard);return;}
  if(action.kind==='rememberPhrase'){schedule(()=>rememberPhrase(action.name,ctx),baseDelay,generation,guard);return;}
  if(action.kind==='clearMemory'){schedule(()=>clearMemory(action.name),baseDelay,generation,guard);return;}
  if(action.kind==='sequence'){const actions=state.sequences.get(nameKey(action.name));if(!actions){log(outputLog,`unknown sequence ${action.name}`);return;}const duration=sequenceDuration(action.name);schedule(()=>{beginSequenceState(action.name,ctx,generation);schedule(()=>endSequenceState(action.name,generation),duration,generation);},baseDelay,generation,guard);let cursor=baseDelay;for(const a of actions){if(a.kind==='wait')cursor+=a.duration;else executeAction(a,ctx,cursor,generation,guard);}return;}
  if(action.kind==='sound'){schedule(()=>playSound(action.source,generation),baseDelay,generation,guard);return;}
  if(action.kind==='midi'){schedule(()=>playMidiAsset(action.source,generation),baseDelay+action.after,generation,guard);return;}
  if(action.kind==='overdub'){
    if(baseDelay)schedule(()=>overdub(action,ctx,baseDelay),baseDelay,generation,guard);
    else overdub(action,ctx,0);
    return;
  }
  if(action.kind==='memoryPlayback'){if(action.loop)startMemoryLoop(action,baseDelay,generation,guard);else schedule(()=>playMemoryOnce({...action,after:0},0,generation,guard),baseDelay+(action.after||0),generation,guard);return;}
  if(action.kind==='memoryNote'){let interval=action.every||0,elapsed=baseDelay+(action.after||0);for(let i=0;i<action.repeat;i++){schedule(()=>{const rec=getMemory(action.memory);if(!rec)return;const base=chooseMemoryBase(action,rec);if(base==null)return;const note=applyMemoryPitchModifiers(base,action),vel=resolveVelocity(action.velocity,memoryVelocity(rec,base,ctx)),ch=action.channel||state.outputChannel||1;sendNote(note,vel,ch,action.duration);},elapsed,generation,guard);elapsed+=interval;interval*=action.accelerate||1;}return;}
  if(action.kind!=='notes')return;let interval=action.every||0,elapsed=baseDelay+(action.after||0);for(let i=0;i<action.repeat;i++){schedule(()=>{let targets=action.targets;if(action.random)targets=[targets[Math.floor(Math.random()*targets.length)]];for(const target of targets){const note=resolveTarget(target,ctx.note??60),vel=resolveVelocity(action.velocity,ctx.velocity??64),ch=action.channel||state.outputChannel||1;sendNote(note,vel,ch,action.duration);}},elapsed,generation,guard);elapsed+=interval;interval*=action.accelerate||1;}
}

function sendBytes(bytes,timestamp){for(const out of selectedOutputs())out.send(bytes,timestamp);}function sendNote(note,velocity,channel=1,duration=220){const status=0x90+((channel-1)&15),off=0x80+((channel-1)&15);markLikelyEcho(note,channel,'on');sendBytes([status,note,velocity]);$('#outputHero').textContent=midiToNoteName(note);$('#outputVelocity').textContent=`velocity ${velocity} · ch ${channel}`;log(outputLog,`${midiToNoteName(note)}  vel ${velocity}  ch ${channel}`);const id=setTimeout(()=>{markLikelyEcho(note,channel,'off');sendBytes([off,note,0]);state.timers.delete(id);},Math.max(10,duration));state.timers.add(id);}
function panic(stopEngine=true){if(stopEngine)state.engineGeneration++;clearTimers();stopActiveAudio();state.sequencePlaying.clear();state.whileStates.clear();sendAllNotesOff();if(stopEngine){state.running=false;state.activeSectionName='';clearMusicalMemory();$('#engineStatus').textContent='stopped';$('#engineStatus').className='status stopped';$('#runButton').textContent='Run rules';updateActiveSectionUI();}}

async function openDb(){return await new Promise((res,rej)=>{const r=indexedDB.open('pianorules-assets',1);r.onupgradeneeded=()=>r.result.createObjectStore('assets',{keyPath:'name'});r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});}async function storeAsset(file){const db=await openDb(),data=await file.arrayBuffer();await new Promise((res,rej)=>{const tx=db.transaction('assets','readwrite');tx.objectStore('assets').put({name:file.name,type:file.type||guessType(file.name),data,updated:Date.now()});tx.oncomplete=res;tx.onerror=()=>rej(tx.error);});state.assets.set(file.name,{name:file.name,type:file.type||guessType(file.name),data});log(outputLog,`asset stored: ${file.name}`);}async function loadAssets(){try{const db=await openDb(),rows=await new Promise((res,rej)=>{const r=db.transaction('assets').objectStore('assets').getAll();r.onsuccess=()=>res(r.result);r.onerror=()=>rej(r.error);});rows.forEach(x=>state.assets.set(x.name,x));if(rows.length)$('#assetDrop').textContent=`${rows.length} saved local asset${rows.length===1?'':'s'} · drop more here`;}catch{}}
function guessType(n){if(/\.mid(i)?(?:$|[?#])/i.test(n))return'audio/midi';if(/\.wav(?:$|[?#])/i.test(n))return'audio/wav';if(/\.mp3(?:$|[?#])/i.test(n))return'audio/mpeg';if(/\.m4a(?:$|[?#])/i.test(n))return'audio/mp4';if(/\.ogg(?:$|[?#])/i.test(n))return'audio/ogg';return'application/octet-stream';}function isAbsoluteUrl(value){try{const u=new URL(value,location.href);return /^https?:$/i.test(u.protocol)&&/^[a-z][a-z0-9+.-]*:/i.test(String(value));}catch{return false;}}function resolveRemoteAssetUrl(source,parsed,rulesBaseUrl=''){return resolveRulesetAssetUrl(source,parsed,rulesBaseUrl,location.href);}function collectReferencedAssets(parsed){const refs=new Set(),scan=actions=>{for(const action of actions)if(action.kind==='sound'||action.kind==='midi')refs.add(action.source);};for(const section of parsed.sections.values()){for(const rule of section.rules)scan(rule.actions);for(const seq of section.sequences.values())scan(seq.actions);}return[...refs];}
async function fetchAsset(url,name){const resp=await fetch(url,{cache:'no-cache'});if(!resp.ok)throw new Error(`${resp.status} ${resp.statusText}`);return{name,type:resp.headers.get('content-type')||guessType(name||url),data:await resp.arrayBuffer(),url};}
async function preloadReferencedAssets(parsed,rulesBaseUrl=''){
  state.remoteAssets.clear();
  const refs=collectReferencedAssets(parsed),errors=[];
  let loaded=0;
  for(const source of refs){
    // Dropped files override remote assets with the same exact reference name.
    if(state.assets.has(source)){
      loaded++;
      log(outputLog,`local asset ready: ${source}`);
      continue;
    }
    const url=resolveRemoteAssetUrl(source,parsed,rulesBaseUrl);
    if(url){
      try{
        const asset=await fetchAsset(url,source);
        state.remoteAssets.set(source,asset);
        loaded++;
        log(outputLog,`asset ready: ${source}`);
      }catch(e){
        errors.push(`Could not preload “${source}” from ${url}: ${e.message}. Check that the file exists in the deployed GitHub Pages version and that capitalization matches exactly.`);
      }
      continue;
    }
    errors.push(`Asset “${source}” is referenced but is neither stored locally nor resolvable from an assets declaration.`);
  }
  if(refs.length)$('#assetDrop').textContent=`${loaded}/${refs.length} referenced assets ready · drop local files here`;
  return errors;
}
async function getAsset(source){
  if(state.assets.has(source))return state.assets.get(source);
  if(state.remoteAssets.has(source))return state.remoteAssets.get(source);
  if(isAbsoluteUrl(source))return await fetchAsset(source,source);
  throw new Error(`Asset “${source}” was not preloaded`);
}
async function playSound(source,generation=state.engineGeneration){try{const a=await getAsset(source);if(!state.running||state.engineGeneration!==generation)return;const blob=new Blob([a.data],{type:a.type}),url=URL.createObjectURL(blob),audio=new Audio(url);state.activeAudio.add(audio);const done=()=>{state.activeAudio.delete(audio);URL.revokeObjectURL(url);};audio.addEventListener('ended',done,{once:true});audio.addEventListener('error',done,{once:true});await audio.play();log(outputLog,`sound ${source}`);}catch(e){log(outputLog,`sound error: ${e.message}`);}}
async function playMidiAsset(source,generation=state.engineGeneration){try{const a=await getAsset(source);if(!state.running||state.engineGeneration!==generation)return;const mf=parseMidiFile(a.data);for(const e of mf.events)schedule(()=>{const ch=e.channel||state.outputChannel,status=(e.status==='on'?0x90:0x80)+((ch-1)&15);markLikelyEcho(e.note,ch,e.status==='on'?'on':'off');sendBytes([status,e.note,e.status==='on'?e.velocity:0]);$('#outputHero').textContent=midiToNoteName(e.note);$('#outputVelocity').textContent=`${e.status==='on'?`velocity ${e.velocity}`:'off'} · ch ${ch}`;log(outputLog,`${midiToNoteName(e.note)} ${e.status==='on'?`vel ${e.velocity}`:'off'}  [${source}]`);},e.time,generation);log(outputLog,`MIDI ${source} · ${mf.events.length} events`);}catch(e){log(outputLog,`MIDI error: ${e.message}`);}}

function clearRulesetContext(){state.rulesetRef='';state.rulesetLabel='';state.rulesetUrl='';state.rulesetBaseUrl='';state.rulesetAssetBaseUrl='';const badge=$('#rulesetBadge');if(badge){badge.hidden=true;badge.textContent='';badge.removeAttribute('title');}document.title='PianoRules — browser MIDI rule engine';}
function showRulesetContext(info){state.rulesetRef=info.ref;state.rulesetLabel=info.label;state.rulesetUrl=info.url;state.rulesetBaseUrl=info.baseUrl;state.rulesetAssetBaseUrl=info.assetBaseUrl;const badge=$('#rulesetBadge');if(badge){badge.hidden=false;badge.textContent=info.label;badge.title=info.url;}document.title=`PianoRules — ${info.label}`;}
async function initializeRulesetFromQuery(){const ref=rulesetFromLocation();if(!ref)return;const startButton=$('#startButton');startButton.disabled=true;startButton.textContent='LOADING RULESET…';$('#startError').textContent='';parseStatus.textContent='loading shared ruleset…';try{const info=await loadRuleset(ref,{appUrl:location.href});showRulesetContext(info);editor.value=info.source;state.appliedSource='';syncEditorHighlight();updateActiveSectionUI();parseStatus.textContent=`loaded ${info.label} · ready to start`;ruleFired.textContent=`ruleset “${info.label}” loaded — press Start Performance`;}catch(error){clearRulesetContext();const message=`Ruleset could not be loaded: ${error.message}`;$('#startError').textContent=message;diagnostics.innerHTML=`<div>${escapeHtml(message)}</div>`;parseStatus.textContent='ruleset load failed · local rules kept';}finally{startButton.disabled=false;startButton.textContent='START PERFORMANCE';}}

const assetDrop=$('#assetDrop');['dragenter','dragover'].forEach(ev=>assetDrop.addEventListener(ev,e=>{e.preventDefault();assetDrop.classList.add('drag');}));['dragleave','drop'].forEach(ev=>assetDrop.addEventListener(ev,e=>{e.preventDefault();assetDrop.classList.remove('drag');}));assetDrop.addEventListener('drop',async e=>{for(const f of e.dataTransfer.files)await storeAsset(f);assetDrop.textContent=`${state.assets.size} saved local asset${state.assets.size===1?'':'s'} · drop more here`;});
$('#runButton').addEventListener('click',()=>startEngine(state.activeSectionName));$('#panicButton').addEventListener('click',()=>panic(true));$('#settingsButton').addEventListener('click',()=>$('#settingsDialog').showModal());$('#fullscreenButton').addEventListener('click',toggleFullscreen);async function toggleFullscreen(){try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen();}catch{}}
$('#startButton').addEventListener('click',async()=>{$('#startError').textContent='';try{await previewSynth.ensure();if($('#fullscreenPreference').checked&&!document.fullscreenElement){try{await document.documentElement.requestFullscreen();}catch{}}await requestMidi();$('#startOverlay').classList.add('hidden');await startEngine();}catch(e){$('#startError').textContent=e.message;}});

const EXAMPLES=[
 ['Remember any chord',`when chord played notes 3..6 within 170ms:\n  remember chord as harmony`],
 ['Harmonic tremolo cloud',`while harmony exists every 70ms:\n  play random note from harmony octave random -2..+2 velocity 14..34 for 55ms`],
 ['Chord-derived ostinato',`while harmony exists every 190ms:\n  play next note from harmony pattern [1 3 2 4 3 2] octave -1 velocity 38 for 100ms`],
 ['Register-limited chord tones',`while harmony exists every 120ms:\n  play random note from harmony range C5..C7 velocity 18..36 for 90ms`],
 ['Morph harmony',`when chord played notes 3..6 within 170ms:\n  morph harmony to chord over 2s`],
 ['Capture and answer a phrase',`when phrase ends after 900ms:\n  remember phrase as melody\n  play remembered melody backwards transpose +12 velocity *0.5 timing *1.2`],
 ['Remember a motif',`when note C7:\n  remember last 8 notes as motif\n  play remembered motif backwards transpose -12`],
 ['Loop remembered material',`when phrase ends after 800ms:\n  remember phrase as phrase1\n  loop remembered phrase1 every 4s velocity *0.55 timing * random 0.9..1.1`],
 ['Five-layer looper',`# Play a phrase, then tap C1 on the next downbeat.\n# Tap C1 to save each additional layer.\nwhen phrase ends on C1:\n  overdub phrase up to 5 layers velocity *0.65`],
 ['Hands-free looper',`when phrase ends after 600ms:\n  overdub phrase up to 5 layers from start velocity *0.65`],
 ['Accelerating echo',`when any note:\n  play +4 velocity input*0.75 repeat 9 every 420ms accelerate 0.84 for 90ms`],
 ['While any key is held',`while any note down every 160ms:\n  play +7 velocity input*0.4 for 70ms`],
 ['Section change',`when note C7:\n  go to section Next Section`],
 ['Delayed MIDI file',`when note F4:\n  play midi "midifile.mid" after 5s`],
 ['File playback',`when note F4:\n  play midi "gesture.mid"\n\nwhen note G4:\n  play sound "resonance.wav"`]
];
function insertExample(code){const src=editor.value,lines=src.split('\n'),headers=[];lines.forEach((line,i)=>{const m=line.match(/^\s*section\s+(.+):\s*$/i);if(m)headers.push({i,name:m[1].trim(),indent:line.match(/^\s*/)?.[0]||''});});if(!headers.length){editor.value=src.trimEnd()+`\n\n${code}\n`;return;}const activeKey=normalizeSectionName(state.activeSectionName||headers[0].name);let idx=headers.findIndex(h=>normalizeSectionName(h.name)===activeKey);if(idx<0)idx=0;const insertAt=idx+1<headers.length?headers[idx+1].i:lines.length,indented=code.split('\n').map(l=>l?'  '+l:'').join('\n');lines.splice(insertAt,0,'',indented,'');editor.value=lines.join('\n');}
$('#examplesButton').addEventListener('click',()=>{const list=$('#examplesList');list.innerHTML='';for(const[name,code]of EXAMPLES){const d=document.createElement('div');d.className='example';d.innerHTML=`<h3>${escapeHtml(name)}</h3><pre>${escapeHtml(code)}</pre><button type="button">Add to current section</button>`;d.querySelector('button').onclick=()=>{insertExample(code);savePrefs();updateEditorState();$('#examplesDialog').close();};list.appendChild(d);}$('#examplesDialog').showModal();});
$('#exportButton').addEventListener('click',()=>{const blob=new Blob([editor.value],{type:'text/plain'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='performance.rules';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);});$('#importInput').addEventListener('change',async e=>{const f=e.target.files[0];if(f){clearRulesetContext();editor.value=await f.text();savePrefs();syncEditorHighlight();await startEngine();}e.target.value='';});
function escapeHtml(s){return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}function sectionRanges(source){const lines=source.replace(/\r/g,'').split('\n'),heads=[];lines.forEach((line,i)=>{const m=line.match(/^\s*section\s+(.+):\s*(?:#.*)?$/i);if(m)heads.push({start:i,name:m[1].trim()});});if(!heads.length)return{lines,ranges:[{start:0,end:lines.length-1,name:'Main'}]};return{lines,ranges:heads.map((h,i)=>({...h,end:(heads[i+1]?.start??lines.length)-1}))};}
function sectionAtEditorPosition(source,position){const clean=source.replace(/\r/g,''),safe=Math.max(0,Math.min(Number(position)||0,clean.length)),line=clean.slice(0,safe).split('\n').length-1,{ranges}=sectionRanges(clean);return ranges.find(r=>line>=r.start&&line<=r.end)||null;}
function activateSectionFromEditorClick(){if(!state.running||editor.selectionStart!==editor.selectionEnd)return;const range=sectionAtEditorPosition(editor.value,editor.selectionStart);if(!range)return;const target=normalizeSectionName(range.name),active=normalizeSectionName(state.activeSectionName);if(!target||target===active)return;if(editor.value!==state.appliedSource){parseStatus.textContent=`changes pending · apply them before switching to ${range.name}`;return;}if(findSection(range.name))activateSection(range.name,'editor click');}
function syncEditorHighlight(){if(!editorHighlight)return;const{lines,ranges}=sectionRanges(editor.value),active=normalizeSectionName(state.activeSectionName||ranges[0]?.name||'Main'),activeRange=ranges.find(r=>normalizeSectionName(r.name)===active)||null;editorHighlight.innerHTML=lines.map((line,i)=>{const isActive=!!activeRange&&i>=activeRange.start&&i<=activeRange.end,isHeader=/^\s*section\s+.+:\s*(?:#.*)?$/i.test(line);return`<span class="editor-line${isActive?' active-section':''}${isHeader?' section-header':''}">${line?escapeHtml(line):'&nbsp;'}</span>`;}).join('');syncEditorScroll();}function syncEditorScroll(){if(!editorHighlight)return;editorHighlight.scrollTop=editor.scrollTop;editorHighlight.scrollLeft=editor.scrollLeft;}
editor.addEventListener('click',activateSectionFromEditorClick);
window.addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'){e.preventDefault();startEngine(state.activeSectionName);}});window.addEventListener('beforeunload',()=>panic(false));
syncEditorHighlight();updateActiveSectionUI();updateMemoryUI();initializeRulesetFromQuery();
