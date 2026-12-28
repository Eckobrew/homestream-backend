import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import os from 'node:os';
import type {InferenceSession,Tensor} from 'onnxruntime-web';
const digest=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex');
export const MODEL_REVISION='751bff37182d3f1213fa05d7196b954e230abad9';
export const MODEL_HASHES:Record<string,string>={"tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0", "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3", "onnx/model_quantized.onnx": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1"};
export const SEMANTIC_ENCODER_VERSION=`minilm:${MODEL_REVISION}:${MODEL_HASHES['onnx/model_quantized.onnx']}`;
export interface TextEncoder {version:string;encode(text:string):Promise<number[]>;close():Promise<void>;}
/** Local files only: model/tokenizer downloads are an explicit preparation step. */
export async function loadSemanticModel(directory:string):Promise<TextEncoder> {
  const manifest=JSON.parse(await readFile(join(directory,'manifest.json'),'utf8')) as {revision:string;files:Record<string,string>};
  if(manifest.revision!==MODEL_REVISION)throw Error('Unsupported semantic model revision');
  const files:Record<string,Buffer>={};
  for(const name of ['tokenizer.json','tokenizer_config.json','onnx/model_quantized.onnx']) {
    const bytes=await readFile(join(directory,name));
    if(digest(bytes)!==MODEL_HASHES[name] || manifest.files[name]!==MODEL_HASHES[name])throw Error('Semantic model integrity check failed');
    files[name]=bytes;
  }
  const {Tokenizer}=await import('@huggingface/tokenizers');
  const tokenizer=new Tokenizer(JSON.parse(files['tokenizer.json'].toString()),JSON.parse(files['tokenizer_config.json'].toString()));
  const envThreads=Number(process.env.SEMANTIC_THREADS||0);
  const availCores=typeof os.availableParallelism==='function'?os.availableParallelism():os.cpus().length||1;

  // Prefer native onnxruntime-node when installed; fall back seamlessly to WASM.
  let ort:any;
  let session:InferenceSession;
  try {
    const nativeId='onnxruntime-node';
    ort=await import(nativeId);
    const nativeThreads=envThreads>0?envThreads:Math.min(4,Math.max(1,availCores-1));
    session=await ort.InferenceSession.create(files['onnx/model_quantized.onnx'],{
      executionProviders:['cpu'],
      graphOptimizationLevel:'all',
      intraOpNumThreads:nativeThreads,
    });
  } catch {
    ort=await import('onnxruntime-web/wasm');
    ort.env.wasm.numThreads=envThreads>0?Math.min(4,envThreads):1;
    ort.env.wasm.proxy=false;
    session=await ort.InferenceSession.create(files['onnx/model_quantized.onnx'],{executionProviders:['wasm'],graphOptimizationLevel:'all'});
  }
  return {version:SEMANTIC_ENCODER_VERSION,async encode(text) {
    const encoded=tokenizer.encode(text),tokens=encoded.ids.length>256?[...encoded.ids.slice(0,255),encoded.ids.at(-1)!]:encoded.ids;
    const feeds:Record<string,Tensor>={};
    for(const name of session.inputNames) {
      const values=name==='input_ids'?tokens:name==='attention_mask'?tokens.map(()=>1):tokens.map(()=>0);
      feeds[name]=new ort.Tensor('int64',BigInt64Array.from(values,BigInt),[1,tokens.length]);
    }
    const outputs=await session.run(feeds),output=outputs.last_hidden_state || outputs[session.outputNames[0]];
    if(output.dims.length!==3 || output.dims[2]!==384)throw Error('Unexpected embedding shape');
    const data=output.data as Float32Array,vector=Array<number>(384).fill(0);
    for(let token=0;token<tokens.length;token++)for(let axis=0;axis<384;axis++)vector[axis]+=data[token*384+axis]/tokens.length;
    const length=Math.sqrt(vector.reduce((sum,v)=>sum+v*v,0));
    return vector.map(v=>v/Math.max(length,1e-12));
  },async close(){await session.release();}};
}
