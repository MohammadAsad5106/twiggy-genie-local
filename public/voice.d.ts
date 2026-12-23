export function splitText(text: string): string[];

export function decodeSpeechChunk(
  chunk: Uint8Array,
  carry?: number | null,
): { samples: Float32Array; carry: number | null };

export function createVoice(getToken: () => string): {
  setHooks(hooks: { interrupt?: () => void; transcript?: (text: string) => void }): void;
  isActive(): boolean;
  push(text: string): void;
  discard(): void;
};
