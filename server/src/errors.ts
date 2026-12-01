import type { ErrorCode } from '../../shared/types.ts';
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  constructor(code: ErrorCode, message: string = code, retryable = false) { super(message); this.code = code; this.retryable = retryable; }
}
export function requireThat(condition: unknown, code: ErrorCode = 'INVALID_PAYLOAD', retryable = false): asserts condition {
  if (!condition) throw new DomainError(code, code, retryable);
}
