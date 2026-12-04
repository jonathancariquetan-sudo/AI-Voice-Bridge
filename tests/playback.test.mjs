import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
function setup(){
 const audios=[], timers=new Map(), elements=new Map();
 class Audio extends EventTarget {
  constructor(){super();audios.push(this);}
  play(){return new Promise((resolve,reject)=>{this.resolve=resolve;this.reject=reject;});}
  pause(){this.paused=true;}
 }
 const document={getElementById(id){if(!elements.has(id))elements.set(id,{addEventListener(){},classList:{toggle(){},add(){},remove(){}}});return elements.get(id);}};
 const ctx=vm.createContext({Audio,document,URL:{revokeObjectURL(){}},navigator:{},setTimeout(fn){const key=Symbol();timers.set(key,fn);return key;},clearTimeout(key){timers.delete(key);}});
 vm.runInContext(source+'\nlastAudioUrl="blob:test";',ctx);
 return {audios,timers,elements,run:code=>vm.runInContext(code,ctx)};
}
test('playback start does not unlock microphone; ended does',async()=>{
 const h=setup(), p=h.run('playTranslation()');await Promise.resolve();
 h.audios[0].resolve();await Promise.resolve();
 assert.equal(h.elements.get('start').disabled,true);
 h.audios[0].dispatchEvent(new Event('ended'));await p;
 assert.equal(h.elements.get('start').disabled,false);assert.equal(h.timers.size,0);
});
test('cancel then stale rejection does not cancel next playback',async()=>{
 const h=setup(), p=h.run('playTranslation()');await Promise.resolve();
 h.run('cancelPlayback()');await p;
 const next=h.run('playTranslation()');await Promise.resolve();
 h.audios[0].reject(new Error('late'));await Promise.resolve();await Promise.resolve();
 assert.equal(h.run('typeof cancelPlayback'),'function');
 assert.equal(h.elements.get('start').disabled,true);
 h.run('cancelPlayback()');await next;assert.equal(h.elements.get('start').disabled,false);
});
test('error and timeout recover microphone controls',async()=>{
 const h=setup();let p=h.run('playTranslation()');await Promise.resolve();
 h.audios[0].dispatchEvent(new Event('error'));await p;
 assert.equal(h.elements.get('start').disabled,false);
 p=h.run('playTranslation()');await Promise.resolve();
 [...h.timers.values()][0]();await p;
 assert.equal(h.elements.get('start').disabled,false);assert.equal(h.timers.size,0);
});

test('ending session while permission is pending stops late microphone stream',async()=>{
 const h=setup();
 h.run('document.getElementById("accessCode").value="test"; globalThis.window={MediaRecorder:true}; globalThis.trackStopped=false; navigator.mediaDevices={getUserMedia:()=>new Promise(resolve=>{globalThis.grantMic=resolve;})};');
 const pending=h.run('startRecording()');
 assert.equal(h.elements.get('stop').disabled,false);
 h.run('endSession(); grantMic({getTracks:()=>[{stop(){globalThis.trackStopped=true;}}]});');
 await pending;
 assert.equal(h.run('trackStopped'),true);
 assert.equal(h.run('mediaStream'),null);
 assert.equal(h.elements.get('start').disabled,false);
});

test('canceled permission rejection cannot unlock a newer pending request',async()=>{
 const h=setup();
 h.run('document.getElementById("accessCode").value="test"; globalThis.window={MediaRecorder:true}; globalThis.requests=[]; navigator.mediaDevices={getUserMedia:()=>new Promise((resolve,reject)=>requests.push({resolve,reject}))};');
 const first=h.run('startRecording()');
 h.run('endSession()');
 assert.equal(h.elements.get('start').disabled,false);
 const second=h.run('startRecording()');
 h.run('requests[0].reject(new Error("late denial"))');
 await first;
 assert.equal(h.run('requestingMic'),true);
 assert.equal(h.elements.get('start').disabled,true);
 h.run('endSession(); requests[1].resolve({getTracks:()=>[{stop(){}}]})');
 await second;
 assert.equal(h.run('requestingMic'),false);
});

test('late recorder events cannot release or contaminate a newer recording',async()=>{
 const h=setup();
 h.run(`document.getElementById("accessCode").value="test";
 globalThis.recorders=[];
 globalThis.MediaRecorder=class {
 static isTypeSupported(){return true;}
 constructor(){this.listeners={};recorders.push(this);}
 addEventListener(name,fn){this.listeners[name]=fn;}
 start(){this.state="recording";}
 stop(){this.state="inactive";}
 emit(name,event){this.listeners[name]?.(event);}
 };
 globalThis.window={MediaRecorder};
 navigator.mediaDevices={getUserMedia:async()=>({getTracks:()=>[{stop(){}}]})};
 `);
 await h.run('startRecording()');
 h.run('finishRecording(); endSession()');
 await h.run('startRecording()');
 h.run('recorders[0].emit("dataavailable",{data:{size:4}}); recorders[0].emit("stop")');
 assert.equal(h.run('mediaRecorder===recorders[1]'),true);
 assert.equal(h.run('mediaRecorder.state'),'recording');
 assert.equal(h.timers.size,1);
 h.run('endSession()');
 assert.equal(h.timers.size,0);
});

test('unsupported preferred MIME types use browser recorder defaults',async()=>{
 const h=setup();
 h.run(`document.getElementById("accessCode").value="test";
 globalThis.MediaRecorder=class {
 static isTypeSupported(){return false;}
 constructor(stream,options){globalThis.recorderOptions=options;}
 addEventListener(){} start(){this.state="recording";} stop(){this.state="inactive";}
 }; globalThis.window={MediaRecorder};
 navigator.mediaDevices={getUserMedia:async()=>({getTracks:()=>[{stop(){}}]})};
 `);
 await h.run('startRecording()');
 assert.equal(h.run('recorderOptions'),undefined);
 assert.equal(h.run('mediaRecorder.state'),'recording');
 h.run('endSession()');
});

test('ending translation aborts fetch and suppresses late response',async()=>{
 const h=setup();
 h.run(`globalThis.AbortController = undefined;`);
 // Inject a minimal controller and deferred fetch into the browser VM.
 h.run(`globalThis.AbortController=class {constructor(){this.signal={aborted:false};} abort(){this.signal.aborted=true;}};
 globalThis.fetch=(url,options)=>{globalThis.requestSignal=options.signal;return new Promise(resolve=>{globalThis.resolveFetch=resolve;});};
 blobToBase64=async()=>"YQ=="; document.getElementById("accessCode").value="test";`);
 h.run('document.getElementById("original").textContent="before"; document.getElementById("translated").textContent="before";');
 const pending=h.run('sendForTranslation({}, "audio/webm")');
 await Promise.resolve();
 assert.equal(h.elements.get('stop').disabled,false);
 h.run('endSession()');
 assert.equal(h.run('requestSignal.aborted'),true);
 h.run('resolveFetch({ok:true,json:async()=>({originalText:"late",translatedText:"late"})})');
 await pending;
 assert.equal(h.elements.get('original').textContent,'before');
 assert.equal(h.elements.get('translated').textContent,'before');
 assert.equal(h.run('isProcessing'),false);
 assert.equal(h.elements.get('start').disabled,false);
});


function speechHarness(){
 const h=setup();
 h.run(`globalThis.clock=0; globalThis.level=0; globalThis.ticks=new Map(); globalThis.closed=0; globalThis.disconnected=0;
 globalThis.performance={now:()=>clock};
 globalThis.setInterval=fn=>{const key=Symbol();ticks.set(key,fn);return key;};
 globalThis.clearInterval=key=>ticks.delete(key);
 globalThis.window={AudioContext:class {
 state="running"; resume(){return Promise.resolve();} close(){closed++;return Promise.resolve();}
 createMediaStreamSource(){return {connect(){},disconnect(){disconnected++;}};}
 createAnalyser(){return {getFloatTimeDomainData(samples){samples.fill(level);}};}
 }};
 mediaRecorder={state:"recording",stop(){this.state="inactive";}};
 monitorSpeechEnd({},mediaRecorder,microphoneRequestGeneration);
 globalThis.advance=(n,value)=>{level=value;for(let i=0;i<n;i++){clock+=100;for(const fn of [...ticks.values()])fn();}};
 `);
 return h;
}
test('endpointing ignores initial silence and finishes after voiced frames plus silence',()=>{
 const h=speechHarness();
 h.run('advance(30,0)');assert.equal(h.run('mediaRecorder.state'),'recording');
 h.run('advance(5,0.1); advance(14,0)');assert.equal(h.run('mediaRecorder.state'),'recording');
 h.run('advance(1,0)');assert.equal(h.run('mediaRecorder.state'),'inactive');
 assert.equal(h.run('ticks.size'),0);assert.equal(h.run('closed'),1);
});
test('manual finish releases endpointing resources',()=>{
 const h=speechHarness();h.run('finishRecording()');
 assert.equal(h.run('ticks.size'),0);assert.equal(h.run('disconnected'),1);
 assert.equal(h.run('closed'),1);
});
test('stale endpointing generation cannot finish recording',()=>{
 const h=speechHarness();h.run('advance(5,0.1); microphoneRequestGeneration++; advance(20,0)');
 assert.equal(h.run('mediaRecorder.state'),'recording');assert.equal(h.run('ticks.size'),0);
});

 test('playback outcome distinguishes completion cancellation and failure',async()=>{
 const h=setup();let p=h.run('playTranslation()');await Promise.resolve();
 h.audios[0].dispatchEvent(new Event('ended'));assert.equal(await p,'completed');
 p=h.run('playTranslation()');await Promise.resolve();h.run('endSession()');assert.equal(await p,'canceled');
 p=h.run('playTranslation()');await Promise.resolve();h.audios[2].dispatchEvent(new Event('error'));assert.equal(await p,'failed');
 assert.equal(h.timers.size,0);
 });


function conversationHarness(outcome, enabled=true){
 const h=setup();
 h.run(`globalThis.AbortController=class {constructor(){this.signal={aborted:false};} abort(){this.signal.aborted=true;}};
 globalThis.Blob=class {}; globalThis.atob=()=> "a";
 globalThis.URL={revokeObjectURL(){},createObjectURL(){return "blob:next";}};
 blobToBase64=async()=> "YQ==";
 globalThis.fetch=async()=>({ok:true,json:async()=>({originalText:"hello",translatedText:"test",audioBase64:"YQ=="})});
 globalThis.restarts=0; startRecording=async()=>{restarts++;};
 $("direction").value="incoming"; $("source").value="ar"; $("target").value="en"; $("accessCode").value="test";
 $("continuous").checked=${enabled};
 playTranslation=async()=>"${outcome}";`);
 return h;
}
test('continuous mode alternates directions only after completed playback',async()=>{
 const h=conversationHarness('completed');
 await h.run('sendForTranslation({}, "audio/webm")');
 assert.equal(h.run('$("direction").value'),'reply');
 assert.equal(h.run('restarts'),1);
 await h.run('sendForTranslation({}, "audio/webm")');
 assert.equal(h.run('$("direction").value'),'incoming');
 assert.equal(h.run('restarts'),2);
});
test('continuous mode never restarts after failed or canceled playback or without opt-in',async()=>{
 for(const [outcome,enabled] of [['failed',true],['canceled',true],['completed',false]]){
  const h=conversationHarness(outcome,enabled);
  await h.run('sendForTranslation({}, "audio/webm")');
  assert.equal(h.run('restarts'),0);
  assert.equal(h.run('$("direction").value'),'incoming');
 }
});
test('ending session during playback prevents even a late completed outcome from restarting',async()=>{
 const h=conversationHarness('completed');
 h.run('playTranslation=()=>new Promise(resolve=>{globalThis.finishPlayback=resolve;})');
 const pending=h.run('sendForTranslation({}, "audio/webm")');
 for(let i=0;i<20 && h.run('typeof finishPlayback')!=='function';i++) await Promise.resolve();
 assert.equal(h.run('typeof finishPlayback'),'function');
 h.run('endSession(); finishPlayback("completed")');
 await pending;
 assert.equal(h.run('restarts'),0);
 assert.equal(h.run('$("continuous").checked'),false);
});

test('fatal recorder error releases microphone and ignores trailing stop and stale errors',async()=>{
 const h=setup();
 h.run(`document.getElementById("accessCode").value="test";
 globalThis.recorders=[]; globalThis.released=0; globalThis.sent=0;
 sendForTranslation=async()=>{sent++;};
 globalThis.MediaRecorder=class {
 static isTypeSupported(){return true;}
 constructor(){this.listeners={};recorders.push(this);}
 addEventListener(name,fn){this.listeners[name]=fn;}
 start(){this.state="recording";}
 stop(){this.state="inactive";}
 emit(name,event){this.listeners[name]?.(event);}
 };
 globalThis.window={MediaRecorder};
 navigator.mediaDevices={getUserMedia:async()=>({getTracks:()=>[{stop(){released++;}}]})};
 $("continuous").checked=true;`);
 await h.run('startRecording()');
 h.run('recorders[0].state="inactive"; recorders[0].emit("error"); recorders[0].emit("dataavailable",{data:{size:4}}); recorders[0].emit("stop")');
 assert.equal(h.run('released'),1);
 assert.equal(h.run('sent'),0);
 assert.equal(h.run('mediaRecorder'),null);
 assert.equal(h.run('$("continuous").checked'),false);
 assert.equal(h.elements.get('start').disabled,false);
 assert.equal(h.timers.size,0);
 await h.run('startRecording()');
 h.run('recorders[0].emit("error"); recorders[0].emit("stop")');
 assert.equal(h.run('mediaRecorder===recorders[1]'),true);
 h.run('endSession()');
 assert.equal(h.run('released'),2);
});

test('missing translation audio invalidates previous replay and prevents restart',async()=>{
 const h=conversationHarness('completed');
 h.run('globalThis.revoked=[]; URL.revokeObjectURL=url=>revoked.push(url); fetch=async()=>({ok:true,json:async()=>({originalText:"new",translatedText:"new"})});');
 await h.run('sendForTranslation({}, "audio/webm")');
 assert.equal(h.run('lastAudioUrl'),null);
 assert.equal(h.run('revoked[0]'),'blob:test');
 assert.equal(h.elements.get('play').disabled,true);
 assert.equal(h.run('restarts'),0);
});

 test('failed translation request invalidates previous replay and prevents restart',async()=>{
 const h=conversationHarness('completed');
 h.run('globalThis.revoked=[]; URL.revokeObjectURL=url=>revoked.push(url); fetch=async()=>({ok:false,status:503,json:async()=>({error:"Unavailable"})});');
 await h.run('sendForTranslation({}, "audio/webm")');
 assert.equal(h.run('lastAudioUrl'),null);
 assert.equal(h.run('revoked[0]'),'blob:test');
 assert.equal(h.elements.get('play').disabled,true);
 assert.equal(h.run('restarts'),0);
 });
