import test from 'node:test';
import assert from 'node:assert/strict';
import {translateAudio} from '../netlify/lib/gemini-translation.mjs';
const base={apiKey:'synthetic-test-key',model:'test-model',audioBase64:'AA==',mimeType:'audio/wav',sourceLanguage:'ar-SA',targetLanguage:'en-US'};
for(const [sourceLanguage,targetLanguage,originalText,translatedText] of [
['ar-SA','en-US','مرحبا','Hello'],['en-US','ar-SA','Hello','مرحبا'],['fil-PH','en-US','Salamat','Thank you'],['en-US','fil-PH','Thank you','Salamat']]){
 test(sourceLanguage+' to '+targetLanguage+' mocked response',async()=>{
 const result=await translateAudio({...base,sourceLanguage,targetLanguage,fetchImpl:async(url,options)=>{
 assert.equal(url,'https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent');
 assert.equal(options.headers['x-goog-api-key'],base.apiKey);
 assert.ok(!url.includes(base.apiKey));
 const body=JSON.parse(options.body);
 assert.equal(body.contents[0].parts[1].inlineData.data,base.audioBase64);
 assert.ok(body.contents[0].parts[0].text.includes(targetLanguage));
 return {ok:true,json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify({originalText,translatedText})}]}}]})};
 }});
 assert.deepEqual(result,{originalText,translatedText});
 });
}
test('missing configuration prevents network call',async()=>{await assert.rejects(translateAudio({...base,apiKey:'',fetchImpl:async()=>assert.fail('unexpected call')}),/configuration/);});
test('upstream error is sanitized',async()=>{await assert.rejects(translateAudio({...base,fetchImpl:async()=>({ok:false,status:429})}),/429/);});
test('invalid response rejected',async()=>{await assert.rejects(translateAudio({...base,fetchImpl:async()=>({ok:true,json:async()=>({})})}),/Invalid Gemini response/);});

test('thought parts are excluded and translated text is trimmed',async()=>{
 const result=await translateAudio({...base,fetchImpl:async()=>({ok:true,json:async()=>({candidates:[{content:{parts:[{thought:true,text:'internal reasoning'},{text:'{"originalText":"  Hello  ",'},{text:'"translatedText":"  مرحبا  "}'}]}}]})})});
 assert.deepEqual(result,{originalText:'Hello',translatedText:'مرحبا'});
});
test('non-string translation is rejected',async()=>{
 await assert.rejects(translateAudio({...base,fetchImpl:async()=>({ok:true,json:async()=>({candidates:[{content:{parts:[{text:'{"originalText":"Hello","translatedText":42}'}]}}]})})}),/Invalid Gemini response/);
});

test('silent audio returns empty transcript and translation',async()=>{
 const result=await translateAudio({...base,fetchImpl:async()=>({ok:true,json:async()=>({candidates:[{content:{parts:[{text:JSON.stringify({originalText:'  ',translatedText:''})}]}}]})})});
 assert.deepEqual(result,{originalText:'',translatedText:''});
});
test('invalid model identifier prevents network request',async()=>{
 await assert.rejects(translateAudio({...base,model:'../invalid',fetchImpl:async()=>assert.fail('unexpected call')}),/configuration/);
});

test('malformed upstream JSON rejects rather than returning a translation',async()=>{
 await assert.rejects(translateAudio({...base,fetchImpl:async()=>({ok:true,json:async()=>({candidates:[{content:{parts:[{text:'not JSON'}]}}]})})}),SyntaxError);
});
test('blocked response without candidates cannot produce a translation',async()=>{
 await assert.rejects(translateAudio({...base,fetchImpl:async()=>({ok:true,json:async()=>({promptFeedback:{blockReason:'SAFETY'}})})}),/Invalid Gemini response/);
});
