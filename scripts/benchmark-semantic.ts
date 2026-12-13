import {readFile,writeFile} from 'node:fs/promises';
import {loadSemanticModel} from '../src/lib/semantic-model';
import {tasteGroups,cosine,semanticText} from '../src/lib/recommendation-semantic';
import {metadataSimilarity,candidateKey} from '../src/lib/recommendation-fusion';
import type {MediaItem} from '../src/types';
const directory=process.argv[2];if(!directory)throw Error('Usage: semantic-benchmark MODEL_DIR [HISTORY_JSON] [REPORT_JSON]');
const start=performance.now(),encoder=await loadSemanticModel(directory),loaded=performance.now();
const texts=['A detective investigates a murder in a small British town.','An investigator solves a mysterious killing in a quiet English village.','An animated musical adventure for children about a friendly dragon.'];
const vectors=[];for(const text of texts)vectors.push(await encoder.encode(text));
const smoke={related:cosine(vectors[0],vectors[1]),unrelated:cosine(vectors[0],vectors[2])};
const report:Record<string,unknown>={model:encoder.version,loadMs:loaded-start,smokeMs:performance.now()-loaded,smoke,passed:false,mode:'shadow',scope:'content-component comparison, not an end-to-end ranking experiment'};
if(process.argv[3]){
 const data=JSON.parse(await readFile(process.argv[3],'utf8')) as {history:MediaItem[];candidates:MediaItem[]};
 const history=[...new Map(data.history.filter(semanticText).map(item=>[candidateKey(item),item])).values()];
 const holdout=history.slice(0,Math.min(40,Math.floor(history.length*0.2))),training=history.slice(holdout.length);
 const seen=new Set(training.map(candidateKey));
 const pool=[...new Map([...holdout,...data.candidates.filter(item=>semanticText(item)&&!seen.has(candidateKey(item)))].map(item=>[candidateKey(item),item])).values()].slice(0,500);
 const seedVectors=[];for(const item of training)seedVectors.push(await encoder.encode(semanticText(item)));
 const groups=tasteGroups(seedVectors,training.map((_,i)=>1/(1+i/20)));
 const scores=[];for(const item of pool){const vector=await encoder.encode(semanticText(item));scores.push({key:candidateKey(item),baseline:metadataSimilarity(item,training),semantic:Math.max(0,...groups.map(group=>cosine(vector,group)))});}
 const targets=new Set(holdout.map(candidateKey)),k=Math.min(50,Math.max(1,Math.floor(pool.length/4)));
 const recall=(field:'baseline'|'semantic')=>[...scores].sort((a,b)=>b[field]-a[field]||a.key.localeCompare(b.key)).slice(0,k).filter(row=>targets.has(row.key)).length/Math.max(1,targets.size);
 Object.assign(report,{holdoutTitles:holdout.length,trainingTitles:training.length,candidateTitles:pool.length,recallAt:k,baselineRecall:recall('baseline'),semanticRecall:recall('semantic')});
 // A component comparison alone cannot approve changing the production ranker.
}
Object.assign(report,{totalMs:performance.now()-start,rssMb:process.memoryUsage().rss/1048576});
await encoder.close();
if(process.argv[4])await writeFile(process.argv[4],JSON.stringify(report,null,2));
console.log(JSON.stringify(report));
