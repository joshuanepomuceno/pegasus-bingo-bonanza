/// <reference types="vite/client" />
interface ImportMetaEnv {
  /** Optional absolute origin of the Socket.IO backend; defaults to the page origin. */
  readonly VITE_SOCKET_URL?: string;
}
