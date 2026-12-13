import {DatabaseSync} from 'node:sqlite';
import {TmdbClient} from '../src/lib/tmdb';
import {enrichCandidates,evidenceFor} from '../src/lib/recommendation-enrichment';
import {recommendationSignals} from '../src/lib/recommendation-signals';
const configFile=process.env.EVALUATION_CONFIG_DB;
let key=process.env.TMDB_API_KEY;
if(configFile){const db=new DatabaseSync(configFile,{readOnly:true});key=JSON.parse((db.prepare("SELECT value FROM documents WHERE kind='config'").get() as {value:string}).value).tmdbApiKey;db.close();}
process.env.HOMESTREAM_RECOMMENDATION_BACKGROUND='1';
const item={id:'tmdb-movie-603',tmdbId:603,title:'The Matrix',type:'Movie' as const,genres:['Science Fiction'],overview:'',posterUrl:'',backdropUrl:'',source:'tmdb' as const,status:'not_requested' as const};
const scores=await enrichCandidates([item],new TmdbClient(key),recommendationSignals('evaluation'));
const evidence=evidenceFor('Movie:603');
const report={sources:evidence.length,hasAudience:evidence.some(value=>value.rating!==undefined),hasGross:evidence.some(value=>value.revenue!==undefined),hasAwards:evidence.some(value=>value.awards!==undefined),hasCritics:evidence.some(value=>Boolean(value.critics?.length)),boundedSupport:(scores.get('Movie:603')||0)<=1.5};
console.log(JSON.stringify(report));
if(!report.hasAudience || (process.env.MDBLIST_API_KEY&&!report.hasCritics))process.exitCode=1;
