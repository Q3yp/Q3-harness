const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

export function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

export interface TruncateUtf8BytesOptions {
  readonly suffix?: string | undefined;
  readonly preserveLines?: boolean | undefined;
  readonly trimEndBeforeSuffix?: boolean | undefined;
}

/**
 * Truncates `value` so the resulting string (including `suffix`) fits within `maxBytes`
 * UTF-8 bytes without splitting multi-byte code points.
 */
export function truncateUtf8Bytes(
  value: string,
  maxBytes: number,
  options: TruncateUtf8BytesOptions = {},
): string {
  const suffix = options.suffix ?? "\n... [truncated]";
  if (utf8ByteLength(value) <= maxBytes) return value;

  const suffixBytes = utf8ByteLength(suffix);
  const bodyBudget = Math.max(0, maxBytes - suffixBytes);

  if (options.preserveLines) {
    const lines = value.split(/\r?\n/);
    const kept: Array<string> = [];
    let bytes = 0;

    for (const line of lines) {
      const piece = kept.length === 0 ? line : `\n${line}`;
      const pieceBytes = utf8ByteLength(piece);
      if (bytes + pieceBytes <= bodyBudget) {
        kept.push(line);
        bytes += pieceBytes;
        continue;
      }
      if (kept.length === 0) {
        let slice = "";
        for (const char of line) {
          const charBytes = utf8ByteLength(char);
          if (bytes + charBytes > bodyBudget) break;
          slice += char;
          bytes += charBytes;
        }
        if (slice.length > 0) kept.push(slice);
      }
      break;
    }

    const body = options.trimEndBeforeSuffix ? kept.join("\n").trimEnd() : kept.join("\n");
    return `${body}${suffix}`;
  }

  const encoded = UTF8_ENCODER.encode(value);
  if (bodyBudget === 0) {
    let end = Math.min(maxBytes, encoded.byteLength);
    while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    return UTF8_DECODER.decode(encoded.subarray(0, end));
  }

  let end = bodyBudget;
  // Back up over UTF-8 continuation bytes so slicing never splits a multi-byte character.
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const head = UTF8_DECODER.decode(encoded.subarray(0, end));
  return `${options.trimEndBeforeSuffix ? head.trimEnd() : head}${suffix}`;
}

/**
 * Splits `text` into UTF-8-byte-bounded chunks, preferring line boundaries and falling back
 * to code-point boundaries for single lines exceeding `maxBytes`.
 */
export function splitUtf8Chunks(text: string, maxBytes: number): ReadonlyArray<string> {
  if (utf8ByteLength(text) <= maxBytes) return [text];
  const chunks: Array<string> = [];
  let current = "";
  const pushLine = (line: string) => {
    const candidate = current === "" ? line : `${current}\n${line}`;
    if (utf8ByteLength(candidate) <= maxBytes) {
      current = candidate;
      return;
    }
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
    if (utf8ByteLength(line) <= maxBytes) {
      current = line;
      return;
    }
    let slice = "";
    for (const char of line) {
      if (utf8ByteLength(slice + char) > maxBytes) {
        if (slice !== "") chunks.push(slice);
        slice = char;
      } else {
        slice += char;
      }
    }
    current = slice;
  };
  for (const line of text.split("\n")) {
    pushLine(line);
  }
  if (current !== "") chunks.push(current);
  return chunks;
}
