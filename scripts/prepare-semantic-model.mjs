import {mkdir,writeFile,readFile,rename,unlink} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
const revision='751bff37182d3f1213fa05d7196b954e230abad9';
const directory=resolve(process.argv[2] || 'data/models/minilm');
await mkdir(directory,{recursive:true});
const expected={"tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0", "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3", "onnx/model_quantized.onnx": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1"};
const files={};
for(const name of ['tokenizer.json','tokenizer_config.json','onnx/model_quantized.onnx']) {
 const target=join(directory,name);await mkdir(resolve(target,'..'),{recursive:true});
 let body;let cached=false;
 try{body=await readFile(target);cached=true;}catch{}
 if(!cached){
  const response=await fetch(`https://huggingface.co/Xenova/all-MiniLM-L6-v2/resolve/${revision}/${name}`,{signal:AbortSignal.timeout(120000)});
  if(!response.ok)throw Error(`Model download failed (${response.status})`);
  body=Buffer.from(await response.arrayBuffer());
 }
 const digest=createHash('sha256').update(body).digest('hex');
 if(digest!==expected[name])throw Error(`Model integrity mismatch for ${name}`);
 if(!cached){
  const temp=`${target}.${process.pid}.tmp`;
  try{await writeFile(temp,body);await rename(temp,target);}
  catch(err){await unlink(temp).catch(()=>{});throw err;}
 }
 files[name]=digest;
}
const manifestTarget=join(directory,'manifest.json');
const manifestTemp=`${manifestTarget}.${process.pid}.tmp`;
try{await writeFile(manifestTemp,JSON.stringify({model:'Xenova/all-MiniLM-L6-v2',revision,license:'Apache-2.0',dimensions:384,files},null,2));await rename(manifestTemp,manifestTarget);}
catch(err){await unlink(manifestTemp).catch(()=>{});throw err;}
console.log(`Pinned CPU model prepared at ${directory}`);
