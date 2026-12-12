// Run with node --test tests/*.test.mjs. Use the actual parser, input handler,
// transport, rules and MIDI file reader with a deterministic clock and port.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = file => readFileSync(new URL('../' + file, import.meta.url));
const load = file => import('data:text/javascript;base64,' + read(file).toString('base64'));
const dsl = await load('dsl.js');
const { PhraseLooper } = await load('looper.js');
const { parseMidiFile } = await load('midi-file.js');
const app = read('app.js').toString().replace(/^import .*$/gm, '');
const score = read('Library/Looper/Looper.rules').toString();

async function performanceTest(source = score) {
  let now = 0, id = 0;
  const timers = new Map(), ui = {}, sent = [], clears = [];
  const port = {
    send(bytes, time = now) { sent.push({bytes:[...bytes], time, queued:now}); },
    clear() { clears.push(now); }
  };
  const element = () => ({
    children:[], lastElementChild:{}, addEventListener(){}, insertAdjacentHTML(){}, prepend(){}
  });
  const context = vm.createContext({
    ...dsl, PhraseLooper, parseMidiFile, rulesetFromLocation:() => '', URLSearchParams,
    window:{location:{search:''},addEventListener(){}},
    localStorage:{getItem(){},setItem(){}},
    document:{querySelector:s => ui[s] ??= element(), createElement:element},
    performance:{now:() => now}, setInterval(){},
    setTimeout(fn, delay) {
      timers.set(++id, {fn, at:now+Math.max(0,delay)});
      return id;
    },
    clearTimeout(i) { timers.delete(i); }
  });
  vm.runInContext(app + '\nglobalThis.engine=state;',context,{filename:'app.js'});
  const state = context.engine;
  state.midi = {outputs:new Map([['test',port]]),inputs:new Map()};
  state.outputSelection = 'test';
  state.assets.set('my song.mid',{data:read('Library/tutorial/smoke.midi')});
  ui['#editor'].value = source;
  assert.equal(await context.startEngine(),true,ui['#diagnostics'].innerHTML);

  async function advance(end) {
    assert.ok(end >= now);
    for(let count=0; ;count++) {
      assert.ok(count<10000,'runaway timer');
      const [entry] = [...timers].filter(([,t]) => t.at<=end).sort((a,b) => a[1].at-b[1].at);
      if(!entry)break;
      const [i,t] = entry;
      timers.delete(i);
      now = t.at;
      await t.fn();
    }
    now = end;
  }
  async function midi(at,note,velocity=80,timeStamp=at) {
    await advance(at);
    context.handleMidi({data:[velocity?0x90:0x80,note,velocity],timeStamp});
  }
  const attacks = () => sent.filter(e => e.bytes[0]===0x90);
  return {advance,midi,attacks,context,ui,timers,state,sent,clears};
}

test('manual cutoff includes rests and excludes the marker, using MIDI timestamps',async () => {
  const {midi,advance,attacks,ui,sent} = await performanceTest();
  await midi(10,24); // C1 on its own does nothing
  await midi(104,60,80,100);
  await midi(207,60,0,200);
  await midi(401,65,90,400);
  await midi(500,65,0);
  await midi(1103,24,80,1100);
  await advance(3150);
  assert.deepEqual(attacks().map(e => [e.time,e.bytes[1],e.bytes[2]]),[
    [1100,60,52],[1400,65,59],[2100,60,52],[2400,65,59],[3100,60,52]
  ]);
  assert.equal(sent.find(e => e.bytes[0]===0x80).time,1200);
  assert.ok(attacks()[1].queued<1400,'hardware attack queued in advance');
  assert.match(ui['#memoryStatus'].textContent,/1\/5 layers · 1.000s/);
});

test('overdubs keep their phase across the boundary and layer six leaves the first five intact',async () => {
  const {midi,advance,attacks,state} = await performanceTest();
  await midi(100,60); await midi(200,60,0); await midi(1100,24);
  await midi(1950,62); await midi(2000,62,0);
  await midi(2150,63); await midi(2190,63,0); await midi(2250,24);
  for(let i=0;i<4;i++){
    await midi(2400+200*i,70+i);
    await midi(2500+200*i,70+i,0);
    await midi(2550+200*i,24);
  }
  await advance(5050);
  const hits = pitch => attacks().filter(e => e.bytes[1]===pitch).map(e => e.time);
  assert.deepEqual(hits(60),[1100,2100,3100,4100]);
  assert.deepEqual(hits(62),[2950,3950,4950]);
  assert.deepEqual(hits(63),[3150,4150]);
  assert.deepEqual(hits(70),[3400,4400]);
  assert.deepEqual(hits(71),[3600,4600]);
  assert.deepEqual(hits(72),[3800,4800]);
  assert.deepEqual(hits(73),[]);
  assert.equal([...state.loopers.values()][0].layers,5);
});

test('hands-free capture measures through release, excludes detection time and aligns on beat one',async () => {
  const {context,midi,advance,attacks} = await performanceTest();
  context.activateSection('Hands free');
  await midi(100,60); await midi(300,60,0);
  await midi(600,65); await midi(900,65,0);
  await advance(1199);
  assert.equal(attacks().length,0);
  await midi(1460,72); await midi(1600,72,0);
  await advance(3650);
  assert.deepEqual(attacks().map(e => [e.time,e.bytes[1]]),[
    [1200,60],[1700,65],[2000,60],[2500,65],[2800,60],[2800,72],[3300,65],[3600,60],[3600,72]
  ]);
});

test('reset, section switch and Panic cancel future sends and clear in-progress takes',async () => {
  const {midi,advance,attacks,context,state,clears,timers} = await performanceTest();
  await midi(100,60); await midi(1100,24);
  await midi(1500,65);
  await midi(2090,25); // C#1 resets, including the queued downbeat at 2100
  await advance(2091);
  assert.deepEqual(clears,[2090]);
  assert.equal(state.loopers.size,0);
  await midi(2200,24);
  await advance(3500);
  assert.equal(attacks().length,2); // includes the cancelled, already submitted message
  await midi(3600,60); await midi(4000,24);
  context.activateSection('Start together');
  assert.equal(state.loopers.size,0);
  await midi(4100,64); await midi(4410,24);
  context.panic(true);
  assert.equal(timers.size,0);
  assert.equal(state.loopers.size,0);
  assert.deepEqual(clears,[2090,4000,4410]);
});

test('late scheduler wakes do not accumulate drift or burst after a suspended tab',() => {
  const loop = new PhraseLooper({limit:5,fromStart:false,velocityFactor:1});
  loop.add([{time:0,note:60,channel:1,velocity:80,offTime:100}],1000.25,true);
  for(const cycle of [1,2,3,20000,20001]){
    const target = cycle*1000.25;
    const {events} = loop.advance(target+12,target+37);
    assert.deepEqual(events.filter(e=>e.velocity).map(e=>e.time),[target]);
    assert.deepEqual(loop.advance(target+15,target+40).events,[]);
  }
});

test('echo guard covers queued notes only when due, and drops cancelled timestamps',async () => {
  const {midi,advance,context} = await performanceTest();
  await midi(100,60); await midi(300,60,0); await midi(1100,24);
  assert.equal(context.isLikelyEcho(60,1,'on'),true);
  await advance(2090);
  assert.equal(context.isLikelyEcho(60,1,'on'),false);
  await advance(2100);
  assert.equal(context.isLikelyEcho(60,1,'on'),true);
  await advance(3090);
  context.panic(true);
  await advance(3100);
  assert.equal(context.isLikelyEcho(60,1,'on'),false);
});

test('browser preview waits for the scheduled time and cancels upcoming attacks on stop',async () => {
  const {midi,advance,context,state} = await performanceTest();
  const played = [];
  context.previewEvent = bytes => { if(bytes[0]===0x90) played.push(bytes[1]); };
  vm.runInContext('previewSynth.send=previewEvent;',context);
  state.outputSelection='__browser_preview__';
  await midi(100,60); await midi(200,60,0); await midi(1100,24);
  await advance(2090);
  assert.deepEqual(played,[60]);
  await advance(2100);
  assert.deepEqual(played,[60,60]);
  await advance(3090);
  context.panic(true);
  await advance(3500);
  assert.deepEqual(played,[60,60]);
});

test('one cycle per take, held key cutoff and overlapping pitches have balanced releases',() => {
  const loop = new PhraseLooper({limit:2,fromStart:false,velocityFactor:1});
  const note = {time:0,note:60,channel:1,velocity:80,offTime:null};
  loop.add([note],1000,true);
  loop.add([{...note,time:1300,offTime:1700},{...note,note:70,time:2301}],2400,true);
  assert.equal(loop.notes.length,2);
  const {events} = loop.advance(1000,4750);
  assert.deepEqual(events.map(e => [e.time,e.velocity]),[
    [1000,80],[2000,0],[2000,80],[3000,0],[3000,80],[3300,0],[3300,80],[3700,0],
    [4000,80],[4300,0],[4300,80],[4700,0]
  ]);
});

test('a held note releases before every retrigger with fractional MIDI timestamps',() => {
  const loop = new PhraseLooper({limit:5,fromStart:false,velocityFactor:1});
  loop.add([{time:100.3,note:60,channel:1,velocity:80,offTime:null}],720.4,true);
  let now = loop.origin;
  for(let i=0;i<5000;i++){
    const {events,next} = loop.advance(now,now+25);
    assert.deepEqual(events.map(e=>e.velocity),i===0?[80]:[0,80]);
    assert.equal(events.at(-1).time,loop.origin+i*loop.period);
    now=next-15;
  }
});

test('MIDI file delay adds to wait and leaves following actions at the cursor',async () => {
  const {midi,advance,attacks} = await performanceTest(`sequence answer:
  wait 250ms
  play midi "my song.mid" after 5s
  play C5
when note D4:
  play sequence answer`);
  await midi(100,62);
  await advance(5349);
  assert.deepEqual(attacks().map(e=>[e.time,e.bytes[1]]),[[350,72]]);
  await advance(5350);
  assert.deepEqual(attacks().map(e=>[e.time,e.bytes[1]]),[[350,72],[5350,44]]);
});

test('delayed file start is cancelled on Panic, restart, section change or release of a while guard',async () => {
  for(const cancel of ['panic','restart','section','release']){
    const {context,midi,advance,attacks} = await performanceTest(`section One:
  while note D4 down:
    play midi "my song.mid" after 500ms
section Two:
  when note C4:
    play C5`);
    await midi(100,62);
    await advance(300);
    if(cancel==='panic')context.panic(true);
    if(cancel==='restart')await context.startEngine();
    if(cancel==='section')context.activateSection('Two');
    if(cancel==='release')await midi(400,62,0);
    await advance(1000);
    assert.deepEqual(attacks(),[],cancel);
  }
});

test('grammar accepts old MIDI actions, delayed sources and rejects invalid modifiers',() => {
  const parse = action => dsl.parseScript('when note C4:\n  '+action);
  for(const [text,source,after] of [
    ['play midi instant.mid','instant.mid',0],
    ["play midi 'my song.mid' after 0.25s",'my song.mid',250],
    ['play midi drum.mid after 80ms','drum.mid',80]
  ]){
    const result = parse(text);
    assert.deepEqual(result.errors,[]);
    const a = result.rules[0].actions[0];
    assert.deepEqual([a.source,a.after],[source,after]);
  }
  for(const bad of ['after','after -1s','after 5','after 1..2s','after 2s more'])
    assert.ok(parse('play midi x.mid '+bad).errors.length,bad);
  assert.ok(parse('overdub phrase').errors.length);
  assert.ok(dsl.parseScript('when phrase ends:\n  overdub phrase up to 0 layers').errors.length);
});
