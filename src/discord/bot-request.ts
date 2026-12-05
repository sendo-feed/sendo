/**
 * Bot の要求に添える指定（docs/decisions/fetch.md の 3）。Bot の fetch（platform/node/discord-rest.ts）は、要求を
 * 1 本ずつ順に送る。順番を待ち終えて送り始めるときに onSend を呼び、取る側は、そこから時間の予算に数える
 */
export type BotRequestInit = RequestInit & { onSend?: () => void };
