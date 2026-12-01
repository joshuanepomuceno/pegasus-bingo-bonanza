import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import { createApp } from '../src/app.ts';
import type { CommandPayloads, CommandResults, Result, RoomSnapshot, RoomState } from '../../shared/types.ts';
import { DEFAULT_ROOM_CONFIG } from '../../shared/patterns.ts';
const origin=process.env.APP_ORIGIN ?? 'http://localhost:5173';
const namespace='bingo-smoke-' + randomUUID();
const apps: ReturnType<typeof createApp>[]=[]; const sockets: Socket[]=[];
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function connect(url:string,path='/api/socket-io/socket.io') {
  const socket=io(url,{path,transports:['websocket'],extraHeaders:{Origin:origin},reconnection:false,timeout:5000}); sockets.push(socket);
  await new Promise<void>((resolve,reject)=>{socket.once('connect',resolve);socket.once('connect_error',reject);}); return socket;
}
async function send<K extends keyof CommandPayloads>(socket:Socket,command:K,payload:CommandPayloads[K]):Promise<CommandResults[K]> {
  const result=await socket.timeout(5000).emitWithAck(command,payload) as Result<CommandResults[K]>;
  if (!result.ok) throw new Error(command + ': ' + result.error.code); return result.data;
}
const meta=()=>({protocolVersion:1 as const,requestId:randomUUID()});
try {
  let urls: string[]=[];
  if (process.env.SMOKE_URL) urls=[process.env.SMOKE_URL,process.env.SMOKE_URL];
  else for(let i=0;i<2;i++) {
    const app=createApp({url:process.env.REDIS_URL ?? 'redis://127.0.0.1:6380',namespace,origin,origins:new Set([origin])}); apps.push(app); await app.ready;
    await new Promise<void>(resolve=>app.http.listen(0,'127.0.0.1',resolve)); const address=app.http.address(); assert.ok(address && typeof address!=='string'); urls.push('http://127.0.0.1:'+address.port);
  }
  const gm=await connect(urls[0]!); const player=await connect(urls[1]!); const replaySocket=await connect(urls[1]!,process.env.SMOKE_URL ? '/api/socket-io/socket.io':'/socket.io');
  const create={...meta(),config:{...DEFAULT_ROOM_CONFIG,allowLateJoin:true}};
  const created=await send(gm,'ROOM_CREATE',create); const code=created.snapshot.room.roomCode;
  assert.equal((await send(gm,'ROOM_CREATE',create)).gmToken,created.gmToken);
  assert.equal((await send(replaySocket,'ROOM_CREATE',create)).gmToken,created.gmToken);
  const join={...meta(),roomCode:code,playerName:'Smoke player'};
  const joined=await send(player,'PLAYER_JOIN',join); assert.equal(joined.snapshot.role,'PLAYER');
  if(joined.snapshot.role!=='PLAYER') throw new Error('Wrong role');
  assert.equal((await send(player,'PLAYER_JOIN',join)).playerToken,joined.playerToken);
  const player2=await connect(urls[0]!); const resumedJoin=await send(player2,'PLAYER_JOIN',join);
  assert.deepEqual(resumedJoin.snapshot.role==='PLAYER' && resumedJoin.snapshot.cards,joined.snapshot.cards);
  const mismatch=await player.timeout(5000).emitWithAck('PLAYER_JOIN',{...join,playerName:'Changed'}); assert.equal(mismatch.error.code,'CONFLICT');
  let room: RoomState=(await send(gm,'ROOM_SYNC_REQUEST',{...meta(),roomCode:code})).room;
  assert.equal(Object.keys(room.players).length,1);
  room=await send(gm,'GAME_START',{...meta(),roomCode:code,expectedRevision:room.revision});
  let seen: RoomSnapshot | undefined; player.on('ROOM_SYNC', s=>{seen=s;});
  const draw={...meta(),roomCode:code,expectedRevision:room.revision};
  const races=await Promise.all([gm.timeout(5000).emitWithAck('NUMBER_DRAW',draw),replaySocket.timeout(5000).emitWithAck('NUMBER_DRAW',{...draw,...meta()})]);
  assert.equal(races.filter(r=>r.ok).length,1); assert.equal(races.find(r=>!r.ok).error.code,'CONFLICT');
  room=(await send(gm,'ROOM_SYNC_REQUEST',{...meta(),roomCode:code})).room;
  const owned=joined.snapshot.cards[0]!; const needed=owned.grid[0].filter((n):n is number=>n!==null);
  while(!needed.every(n=>room.drawnNumbers.includes(n))) {
    await delay(65); room=await send(gm,'NUMBER_DRAW',{...meta(),roomCode:code,expectedRevision:room.revision});
  }
  const claim=await send(player,'BINGO_CLAIM',{...meta(),roomCode:code,cardId:owned.cardId,patternId:'row-1',daubedNumbers:owned.grid.flat().filter((n):n is number=>n!==null && room.drawnNumbers.includes(n))});
  await delay(70);
  const reviewed=await send(gm,'CLAIM_REVIEW',{...meta(),roomCode:code,expectedRevision:room.revision,claimId:claim.claimId,decision:'ACCEPTED'}); assert.equal(reviewed.decision,'ACCEPTED');
  player.disconnect(); const resumed=await connect(urls[1]!);
  const snapshot=await send(resumed,'SESSION_RESUME',{...meta(),roomCode:code,token:joined.playerToken});
  assert.equal(snapshot.role,'PLAYER'); assert.equal(snapshot.claims[0]!.decision,'ACCEPTED');
  assert.ok(snapshot.room.players[joined.snapshot.playerId]!.connected); assert.equal(snapshot.room.revision,room.revision);
  assert.ok(seen && seen.room.drawnNumbers.length>0,'Cross-instance sync delivered');
  if(apps.length) {
    const raw=(await apps[0]!.store.read(code)).raw; assert.ok(!raw.includes(created.gmToken)); assert.ok(!raw.includes(joined.playerToken));
    const replayKeys=await apps[0]!.store.client.keys(apps[0]!.store.prefix+'replay:*');
    for(const key of replayKeys) {const cached=await apps[0]!.store.client.get(key); assert.ok(!cached!.includes(created.gmToken) && !cached!.includes(joined.playerToken));}
  }
  console.log(process.env.SMOKE_URL
    ? 'PASS: deployed endpoint smoke; create/join replay, routing, draw conflict, private sync, claim/review, resume and presence. Instance placement and stored credential encryption were not inspected.'
    : 'PASS: two-instance Redis smoke; create/join replay, routing, CAS draw race, private sync, claim/review, resume, presence and encrypted credentials.');
} finally {
  sockets.forEach(s=>s.disconnect());
  if(apps[0]?.store.client.isReady) {const keys=await apps[0].store.client.keys(apps[0].store.prefix+'*'); if(keys.length) await apps[0].store.client.del(keys);}
  await Promise.all(apps.map(app=>app.close()));
}
