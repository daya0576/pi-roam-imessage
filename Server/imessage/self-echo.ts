/**
 * Self-echo filter — prevents the bot from replying to its own messages.
 *
 * In a self-chat, the Messages app echoes outgoing messages back as incoming.
 * Register each outgoing reply with remember() before sending. When the echo
 * arrives, isEcho() detects the match and the caller drops the message.
 * Each entry is consumed on first match so identical human follow-ups pass through.
 */

interface ExpiringEntry {
  value: string;
  expiresAt: number;
}

function createExpiringSet(ttlMs: number) {
  const entries: ExpiringEntry[] = [];

  function prune(): void {
    const now = Date.now();
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].expiresAt <= now) entries.splice(i, 1);
    }
  }

  function add(value: string): void {
    prune();
    entries.push({ value, expiresAt: Date.now() + ttlMs });
  }

  function consume(value: string): boolean {
    prune();
    const idx = entries.findIndex((e) => e.value === value);
    if (idx === -1) return false;
    entries.splice(idx, 1);
    return true;
  }

  return { add, consume };
}

export interface SelfEchoFilter {
  remember(chatGuid: string, text: string): void;
  isEcho(chatGuid: string, text: string): boolean;
}

export function createSelfEchoFilter(ttlMs = 60_000): SelfEchoFilter {
  const buckets = new Map<string, ReturnType<typeof createExpiringSet>>();

  function normalise(text: string): string {
    return text.replace(/\r\n?/g, "\n").trim().toLowerCase();
  }

  function getBucket(chatGuid: string) {
    let bucket = buckets.get(chatGuid);
    if (!bucket) {
      bucket = createExpiringSet(ttlMs);
      buckets.set(chatGuid, bucket);
    }
    return bucket;
  }

  return {
    remember(chatGuid: string, text: string): void {
      getBucket(chatGuid).add(normalise(text));
    },
    isEcho(chatGuid: string, text: string): boolean {
      return getBucket(chatGuid).consume(normalise(text));
    },
  };
}
