import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../netlify/functions/translate-turn.mjs';

test('Gemini endpoint regression, mocked network only', async () => {
 const keys=['OPENAI_API_KEY','APP_ACCESS_CODE','TRANSLATION_PROVIDER','GEMINI_API_KEY','GEMINI_MODEL'];
 const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]]));
 const originalFetch=globalThis.fetch;
 Object.assign(process.env,{OPENAI_API_KEY:'test-openai',APP_ACCESS_CODE:'test-access',TRANSLATION_PROVIDER:'gemini',GEMINI_API_KEY:'test-gemini',GEMINI_MODEL:'test-model'});
 let calls=[];
 let mode='success';
 globalThis.fetch=async(url,options)=>{
  calls.push(url);
  if(url.includes('generativelanguage.googleapis.com')){
   assert.equal(options.headers['x-goog-api-key'],'test-gemini');
   if(mode==='failure') return new Response('{}',{status:429});
   return Response.json({candidates:[{content:{parts:[{text:JSON.stringify({originalText:mode==='empty'?'':'Hello',translatedText:'مرحبا'})}]}}]});
  }
  assert.equal(url,'https://api.openai.com/v1/audio/speech');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted,false);
  assert.equal(JSON.parse(options.body).input,'مرحبا');
  if(mode==='speech-timeout') return new Promise((resolve,reject)=>{
   options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});
  });
  if(mode==='speech-failure') return new Response('{}',{status:503});
  if(mode==='speech-empty') return new Response(new Uint8Array());
  return new Response(new Uint8Array([1,2,3]));
 };
 const request=(headers={},body={audioBase64:'AA==',mimeType:'audio/wav',sourceLanguage:'en-US',targetLanguage:'ar-SA'})=>new Request('https://example.test/translate',{method:'POST',headers:{origin:'https://example.test',host:'example.test','x-app-access-code':'test-access',...headers},body:JSON.stringify(body)});
 try {
  assert.equal((await handler(request({origin:'https://other.test'}))).status,403);
  assert.equal((await handler(request({'x-app-access-code':'wrong'}))).status,401);
  assert.equal((await handler(request({},{}))).status,400);
  assert.equal(calls.length,0);
  const response=await handler(request());
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{originalText:'Hello',translatedText:'مرحبا',audioBase64:'AQID',audioMimeType:'audio/mpeg',sourceLanguage:'en-US',targetLanguage:'ar-SA'});
  assert.equal(calls.length,2);
  // Verify both required language pairs reach the configured provider and preserve routing metadata.
  for (const [sourceLanguage,targetLanguage] of [['ar-SA','en-US'],['fil-PH','en-US'],['en-US','fil-PH']]) {
   calls=[];
   const pairResponse=await handler(request({}, {audioBase64:'AA==',mimeType:'audio/wav',sourceLanguage,targetLanguage}));
   assert.equal(pairResponse.status,200);
   const pair=await pairResponse.json();
   assert.equal(pair.sourceLanguage,sourceLanguage);
   assert.equal(pair.targetLanguage,targetLanguage);
   assert.equal(calls.length,2);
  }
  mode='speech-failure'; calls=[];
  assert.equal((await handler(request())).status,502);
  assert.equal(calls.length,2);
  // Exercise a real abort event with a shortened deadline; no external network.
  const originalTimeout=AbortSignal.timeout;
  try {
   AbortSignal.timeout=(ms)=>{
    assert.equal(ms,15000);
    const controller=new AbortController();
    setTimeout(()=>controller.abort(new DOMException('Test deadline','TimeoutError')),10);
    return controller.signal;
   };
   mode='speech-timeout'; calls=[];
   const timedOut=await handler(request());
   assert.equal(timedOut.status,500);
   assert.equal(calls.length,2);
   assert.match((await timedOut.json()).error,/could not complete/);
  } finally { AbortSignal.timeout=originalTimeout; }
  mode='speech-empty'; calls=[];
  assert.equal((await handler(request())).status,502);
  assert.equal(calls.length,2);
  delete process.env.GEMINI_MODEL; calls=[];
  assert.equal((await handler(request())).status,503);
  assert.equal(calls.length,0);
  process.env.GEMINI_MODEL='test-model';
  mode='failure'; calls=[];
  assert.equal((await handler(request())).status,502);
  assert.equal(calls.length,1);
  mode='empty'; calls=[];
  assert.equal((await handler(request())).status,422);
  assert.equal(calls.length,1);
 } finally {
  globalThis.fetch=originalFetch;
  for(const k of keys) {if(saved[k]===undefined) delete process.env[k]; else process.env[k]=saved[k];}
 }
});
