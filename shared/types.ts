/** Protocol v1. Runtime validation is required at every network boundary. */
export type Five<T> = readonly [T, T, T, T, T];
export type Grid<T> = Five<Five<T>>;
export type Coordinate = readonly [0 | 1 | 2 | 3 | 4, 0 | 1 | 2 | 3 | 4];
export type BingoVariant = '75-BALL';
export interface PatternDefinition {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  /** Every true cell must match. Alternative lines have separate IDs. */
  readonly matrix: Grid<boolean>;
}
export interface BingoCard {
  readonly cardId: string;
  readonly ownerId: string;
  readonly grid: Grid<number | null>;
}
export interface RoomConfig {
  readonly variant: BingoVariant;
  readonly cardsPerPlayer: number;
  readonly selectedPatterns: readonly PatternDefinition[];
  readonly allowLateJoin: boolean;
  readonly daubMode: 'AUTO' | 'MANUAL';
}
export type RoomStatus = 'LOBBY' | 'IN_PROGRESS' | 'PAUSED' | 'ENDED';
export interface PlayerSummary {
  readonly id: string;
  readonly name: string;
  readonly connected: boolean;
  readonly cardCount: number;
}
export interface RoomState {
  readonly protocolVersion: 1;
  readonly roomCode: string;
  readonly revision: number;
  readonly status: RoomStatus;
  readonly config: RoomConfig;
  readonly drawnNumbers: readonly number[];
  readonly currentNumber: number | null;
  readonly players: Readonly<Record<string, PlayerSummary>>;
  readonly expiresAt: number;
}
export interface BingoClaim {
  readonly claimId: string;
  readonly playerId: string;
  readonly playerName: string;
  readonly cardId: string;
  readonly patternId: string;
  readonly patternName: string;
  readonly cardSnapshot: Grid<number | null>;
  readonly matchedIndices: readonly Coordinate[];
  readonly timestamp: number;
  readonly drawCountAtClaim: number;
  readonly isValidNumbers: boolean;
  readonly isValidPattern: boolean;
  readonly decision: 'PENDING' | 'ACCEPTED' | 'REJECTED';
}
export type RoomSnapshot =
  | { readonly role: 'GM'; readonly room: RoomState; readonly claims: readonly BingoClaim[] }
  | { readonly role: 'PLAYER'; readonly room: RoomState; readonly playerId: string;
      readonly cards: readonly BingoCard[]; readonly claims: readonly BingoClaim[] };
export type ErrorCode = 'INVALID_PAYLOAD' | 'UNAUTHORIZED' | 'ROOM_NOT_FOUND'
  | 'ROOM_EXPIRED' | 'ROOM_FULL' | 'INVALID_STATE' | 'LATE_JOIN_DISABLED'
  | 'NUMBERS_EXHAUSTED' | 'CARD_NOT_OWNED' | 'PATTERN_NOT_ACTIVE'
  | 'INVALID_CLAIM' | 'CLAIM_NOT_FOUND' | 'CONFLICT' | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE' | 'PROTOCOL_MISMATCH';
export type Result<T> = { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: { readonly code: ErrorCode;
      readonly message: string; readonly retryable: boolean } };
export interface RequestMeta { readonly requestId: string; readonly protocolVersion: 1 }
export interface RoomCommand extends RequestMeta { readonly roomCode: string }
export interface RevisionCommand extends RoomCommand { readonly expectedRevision: number }
export interface CommandPayloads {
  ROOM_CREATE: RequestMeta & { readonly config: RoomConfig };
  SESSION_RESUME: RoomCommand & { readonly token: string };
  PLAYER_JOIN: RoomCommand & { readonly playerName: string };
  ROOM_SYNC_REQUEST: RoomCommand;
  ROOM_CONFIGURE: RevisionCommand & { readonly config: RoomConfig };
  GAME_START: RevisionCommand;
  GAME_PAUSE: RevisionCommand;
  GAME_RESUME: RevisionCommand;
  GAME_END: RevisionCommand;
  NUMBER_DRAW: RevisionCommand;
  BINGO_CLAIM: RoomCommand & { readonly cardId: string; readonly patternId: string;
    readonly daubedNumbers: readonly number[] };
  CLAIM_REVIEW: RevisionCommand & { readonly claimId: string;
    readonly decision: 'ACCEPTED' | 'REJECTED' };
}
export interface CommandResults {
  ROOM_CREATE: { readonly gmToken: string; readonly joinUrl: string; readonly snapshot: RoomSnapshot };
  PLAYER_JOIN: { readonly playerToken: string; readonly snapshot: RoomSnapshot };
  SESSION_RESUME: RoomSnapshot;
  ROOM_SYNC_REQUEST: RoomSnapshot;
  ROOM_CONFIGURE: RoomState;
  GAME_START: RoomState;
  GAME_PAUSE: RoomState;
  GAME_RESUME: RoomState;
  GAME_END: RoomState;
  NUMBER_DRAW: RoomState;
  BINGO_CLAIM: BingoClaim;
  CLAIM_REVIEW: BingoClaim;
}
export type ClientToServerEvents = {
  [K in keyof CommandPayloads]: (payload: CommandPayloads[K], ack: (result: Result<CommandResults[K]>) => void) => void;
};
export interface ServerToClientEvents {
  ROOM_SYNC: (snapshot: RoomSnapshot) => void;
  NUMBER_DRAWN: (payload: { readonly roomCode: string; readonly revision: number;
    readonly number: number; readonly history: readonly number[] }) => void;
  CLAIM_RECEIVED: (payload: { readonly roomCode: string; readonly revision: number; readonly claim: BingoClaim }) => void;
  CLAIM_UPDATED: (payload: { readonly roomCode: string; readonly revision: number; readonly claim: BingoClaim }) => void;
  SESSION_EXPIRED: (payload: { readonly roomCode: string; readonly reason: 'ROOM_EXPIRED' | 'TOKEN_REVOKED' }) => void;
}
