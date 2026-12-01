import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { card, hash, seal, unseal } from '../../server/src/crypto.ts';
import { validate, config } from '../../server/src/validation.ts';
import { join, mutate, snapshot, type StoredRoom, type Principal } from '../../server/src/domain.ts';
import { DEFAULT_ROOM_CONFIG, PRESET_PATTERNS } from '../../shared/patterns.ts';
import { validateBingoCard, verifyBingoClaim } from './helpers/specOracle.ts';
const meta = () => ({protocolVersion:1 as const, requestId:randomUUID()});
function fixture() {
  const gm: Principal = {roomCode:'ABCD2345', role:'GM', id:'gm'};
  const state: StoredRoom = {room:{protocolVersion:1, roomCode:gm.roomCode, revision:1, status:'LOBBY', config:DEFAULT_ROOM_CONFIG, drawnNumbers:[], currentNumber:null, players:{}, expiresAt:Date.now()+86400000}, cards:{}, tokens:{[hash('gm')]:gm}, claims:[]};
  const player = join(state,'Player','player'); return {state,gm,player};
}
test('generated cards satisfy independent row-major oracle', () => {
  const signatures = new Set<string>();
  for (let i=0;i<1000;i++) {const c=card('p'); const result=validateBingoCard(c); assert.equal(result.ok,true); signatures.add(JSON.stringify(c.grid));}
  assert.equal(signatures.size,1000);
});
test('runtime boundary validates metadata, Unicode, config and prototype keys', () => {
  assert.equal((validate('PLAYER_JOIN',{...meta(),roomCode:' abcd2345 ',playerName:'\u{1F3AF}'.repeat(32)})).roomCode,'ABCD2345');
  assert.throws(() => validate('PLAYER_JOIN',{...meta(),roomCode:'ABCD2345',playerName:'\u{1F3AF}'.repeat(33)}));
  assert.throws(() => validate('PLAYER_JOIN',JSON.parse('{"__proto__":{},"protocolVersion":1}')));
  assert.throws(() => validate('ROOM_CREATE',{...meta(),protocolVersion:2,config:DEFAULT_ROOM_CONFIG}));
  const preset=PRESET_PATTERNS[0]!;
  assert.equal(config({...DEFAULT_ROOM_CONFIG, selectedPatterns:[{...preset,name:'Blackout'}]}).selectedPatterns[0]!.name,preset.name);
  assert.throws(() => config({...DEFAULT_ROOM_CONFIG,cardsPerPlayer:7}));
});
test('claims match independent oracle, invalid claims do not poison dedup, decisions are final', () => {
  const {state,gm,player}=fixture(); const owned=state.cards[player.id]![0]!;
  state.room={...state.room,status:'IN_PROGRESS'};
  const payload={...meta(),roomCode:gm.roomCode,cardId:owned.cardId,patternId:'row-1',daubedNumbers:[] as number[]};
  assert.throws(() => mutate(state,player,'BINGO_CLAIM',payload)); assert.equal(state.claims.length,0);
  state.room={...state.room,drawnNumbers:Array.from({length:75},(_,i)=>i+1)};
  payload.daubedNumbers=owned.grid.flat().filter((n): n is number => n!==null);
  assert.equal(verifyBingoClaim({card:owned,drawnNumbers:state.room.drawnNumbers,activePatterns:state.room.config.selectedPatterns,patternId:payload.patternId,daubedNumbers:payload.daubedNumbers}).ok,true);
  const rev=state.room.revision;
  mutate(state,player,'BINGO_CLAIM',payload); mutate(state,player,'BINGO_CLAIM',{...payload,...meta()});
  assert.equal(state.claims.length,1); assert.equal(state.room.revision,rev); assert.equal(state.claims[0]!.drawCountAtClaim,75);
  const review={...meta(),roomCode:gm.roomCode,expectedRevision:rev,claimId:state.claims[0]!.claimId,decision:'ACCEPTED' as const};
  mutate(state,gm,'CLAIM_REVIEW',review); mutate(state,gm,'CLAIM_REVIEW',review);
  assert.throws(() => mutate(state,gm,'CLAIM_REVIEW',{...review,decision:'REJECTED'}));
  assert.equal(state.room.revision,rev);
});
test('draws exhaust exactly 75 distinct numbers; role snapshots isolate cards', () => {
  const {state,gm,player}=fixture(); const other=join(state,'Other','other');
  mutate(state,gm,'GAME_START',{...meta(),roomCode:gm.roomCode,expectedRevision:state.room.revision});
  for(let i=0;i<75;i++) mutate(state,gm,'NUMBER_DRAW',{...meta(),roomCode:gm.roomCode,expectedRevision:state.room.revision});
  assert.equal(new Set(state.room.drawnNumbers).size,75);
  assert.throws(() => mutate(state,gm,'NUMBER_DRAW',{...meta(),roomCode:gm.roomCode,expectedRevision:state.room.revision}));
  const view=snapshot(state,player); assert.equal(view.role,'PLAYER'); assert.ok(!JSON.stringify(view).includes(state.cards[other.id]![0]!.cardId)); assert.ok(!('cards' in snapshot(state,gm)));
});
test('replay ciphertext needs original request secret', () => {
  const secret=randomUUID(); const ciphertext=seal({token:'secret'},secret);
  assert.ok(!ciphertext.includes('secret')); assert.deepEqual(unseal(ciphertext,secret),{token:'secret'}); assert.throws(() => unseal(ciphertext,randomUUID()));
});

