import type { MediaItem } from '@/types';
import { contentKey, type RecommendationSignals } from '@/lib/recommendation-signals';
import { stateDatabase } from '@/state/database';

/** Use observed timestamps, rather than assuming the merged recentItems array is chronological. */
export function historicalTitles(profile:string,signals:RecommendationSignals):Array<{item:MediaItem;at:number}> {
  const db=stateDatabase();
  const times=new Map<string,number>();
  const record=(key:string,at:number)=>{if(Number.isFinite(at)&&at>0) times.set(key,Math.min(times.get(key)??Infinity,at));};
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='netflix_watch_history'").get()) {
    const rows=db.prepare('SELECT metadata_json,MIN(watched_at) at FROM netflix_watch_history WHERE profile_id=? AND metadata_json IS NOT NULL GROUP BY json_extract(metadata_json,\'$.id\')')
      .all(profile) as Array<{metadata_json:string;at:number}>;
    for(const row of rows){try{record(contentKey(JSON.parse(row.metadata_json)),row.at);}catch{/* malformed legacy metadata */}}
  }
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='recommendation_activity'").get()) {
    const rows=db.prepare('SELECT content_key,viewed_at FROM recommendation_activity WHERE profile_id=? AND watch_seconds>=120').all(profile) as Array<{content_key:string;viewed_at:number}>;
    for(const row of rows)record(row.content_key,row.viewed_at);
  }
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='native_watch_history'").get()) {
    const rows=db.prepare(`SELECT m.id,m.type,m.tmdb_id,p.last_played_at FROM native_watch_history p
      JOIN native_media_items m ON m.id=COALESCE(p.series_id,p.item_id) WHERE p.profile_id=? AND (p.played=1 OR p.watch_seconds>=120)`)
      .all(profile) as Array<{id:string;type:MediaItem['type'];tmdb_id:number;last_played_at:string}>;
    for(const row of rows)record(contentKey({id:row.id,type:row.type,tmdbId:row.tmdb_id}),Date.parse(row.last_played_at));
  }
  const unique=new Map(signals.recentItems.filter(i=>i.tmdbId).map(item=>[contentKey(item),item]));
  return [...unique].filter(([key])=>times.has(key)).map(([key,item])=>({item,at:times.get(key)!})).sort((a,b)=>a.at-b.at||contentKey(a.item).localeCompare(contentKey(b.item)));
}

/** No current feedback, peers or target item can leak into a historical example's taste features. */
export function historicalSignals(base:RecommendationSignals,older:MediaItem[]):RecommendationSignals {
  const genreWeights=new Map<string,number>();
  for(const item of older) for(const genre of item.genres||[]) {
    const key=genre.toLowerCase().trim();genreWeights.set(key,(genreWeights.get(key)||0)+1);
  }
  return {...base,recentItems:[...older].reverse(),genreWeights,boosts:new Map(),peopleWeights:new Map(),
    peerItems:[],ratedItems:[],ignored:new Map(),failed:new Set()};
}
