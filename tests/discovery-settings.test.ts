import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '@/app';
import { closeStateDatabases, writeState } from '@/state/database';
import { getServerConfig } from '@/lib/config';

test('integration settings preserve Trakt credentials and disable YouTube across API versions', async () => {
  const directory = await mkdtemp(join(tmpdir(),'homestream-discovery-settings-'));
  const previous = process.env.DATA_DIR, oldToken = process.env.HOMESTREAM_MOBILE_TOKEN; process.env.DATA_DIR = directory;
  process.env.HOMESTREAM_MOBILE_TOKEN = 'test-discovery-mobile-token-32-characters';
  writeState('config',{tmdbApiKey:'',traktClientId:'private-trakt-client'});
  const app = createApp(), headers = {origin:'http://localhost',host:'localhost',authorization:`Bearer ${process.env.HOMESTREAM_MOBILE_TOKEN}`};
  const save = (payload:Record<string,unknown>) => app.inject({method:'POST',url:'/api/v1/integrations',headers,payload:{action:'save',...payload}});
  try {
    const integrations = (await app.inject('/api/v1/integrations')).json();
    assert.equal(integrations.features.youtubeEnabled,true);
    assert.equal(integrations.integrations.find((entry:{id:string})=>entry.id==='trakt').configured,true);
    assert.ok(!JSON.stringify(integrations).includes('private-trakt-client'));
    assert.equal((await save({integration:'trakt',secret:'',enabled:false})).statusCode,200);
    assert.equal(getServerConfig().traktClientId,'private-trakt-client');
    assert.equal(getServerConfig().traktEnabled,false);
    assert.equal((await save({integration:'youtube',enabled:'false'})).statusCode,400);
    assert.equal((await save({integration:'youtube',enabled:false})).statusCode,200);
    assert.equal((await app.inject('/api/v1/config')).json().youtubeEnabled,false);
    assert.equal((await app.inject({url:'/api/mobile/v1/capabilities',headers})).json().youtubeEnabled,false);
    for(const prefix of ['/api','/api/v1','/api/mobile/v1']) {
      assert.equal((await app.inject({url:`${prefix}/youtube/search?q=test`,headers})).statusCode,403);
      assert.equal((await app.inject({method:'POST',url:`${prefix}/youtube/download`,headers,payload:{videoId:'test',title:'Test video'}})).statusCode,403);
    }
    assert.equal((await save({integration:'youtube',enabled:true})).statusCode,200);
    assert.equal((await app.inject('/api/v1/youtube/search?q=')).statusCode,200);
    assert.equal(getServerConfig().traktClientId,'private-trakt-client');
    assert.equal((await save({integration:'trakt',secret:'updated-client',enabled:true})).statusCode,200);
    assert.equal(getServerConfig().traktClientId,'updated-client');
  } finally {
    await app.close();closeStateDatabases();
    if(previous===undefined)delete process.env.DATA_DIR;else process.env.DATA_DIR=previous;
    if(oldToken===undefined)delete process.env.HOMESTREAM_MOBILE_TOKEN;else process.env.HOMESTREAM_MOBILE_TOKEN=oldToken;
    await rm(directory,{recursive:true,force:true});
  }
});
