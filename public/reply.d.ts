export type ReplyBlock =
  | { type: 'list'; items: string[] }
  | { type: 'paragraph'; text: string };

export function replyBlocks(text: string): ReplyBlock[];
export function speechText(text: string): string;
