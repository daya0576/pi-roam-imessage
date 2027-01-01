/**
 * Rich-text sending for Messages.app (direct messages only).
 *
 * Parses basic markdown into spans, runs a macOS AppKit helper to
 * place RTF + plain text on the macOS pasteboard, opens the target Messages
 * conversation, and pastes/sends via UI automation.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const DEFAULT_RICH_TEXT_OPTIONS = { markdown: true } as const;

export interface RichTextOptions {
  markdown?: boolean;
}

interface Span {
  text: string;
  bold: boolean;
  italic: boolean;
  strikethrough: boolean;
}

function recipientFromChatGuid(chatGuid: string): string {
  return chatGuid.split(";").pop() ?? chatGuid;
}

export function parseMarkdownToSpans(markdown: string): Span[] {
  const spans: Span[] = [];
  const pattern = /(\*\*[^*]+\*\*|~~[^~]+~~|__[^_]+__|_[^_]+_)/g;
  let lastIndex = 0;
  for (const match of markdown.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      spans.push({
        text: markdown.slice(lastIndex, index),
        bold: false,
        italic: false,
        strikethrough: false,
      });
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**")) {
      spans.push({
        text: token.slice(2, -2),
        bold: true,
        italic: false,
        strikethrough: false,
      });
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      spans.push({
        text: token.slice(2, -2),
        bold: false,
        italic: false,
        strikethrough: true,
      });
    } else if (token.startsWith("__") && token.endsWith("__")) {
      spans.push({
        text: token.slice(2, -2),
        bold: false,
        italic: true,
        strikethrough: false,
      });
    } else if (token.startsWith("_") && token.endsWith("_")) {
      spans.push({
        text: token.slice(1, -1),
        bold: true,
        italic: false,
        strikethrough: false,
      });
    }
    lastIndex = index + token.length;
  }
  if (lastIndex < markdown.length) {
    spans.push({
      text: markdown.slice(lastIndex),
      bold: false,
      italic: false,
      strikethrough: false,
    });
  }
  return spans;
}

function plainTextToSpans(text: string): Span[] {
  return [{ text, bold: false, italic: false, strikethrough: false }];
}

async function openConversation(
  recipient: string,
  signal?: AbortSignal,
): Promise<void> {
  const encoded = encodeURIComponent(recipient);
  await execFileAsync("open", [`messages://open?addresses=${encoded}`], {
    timeout: 10_000,
    signal,
  });
}

// RTF uses signed UTF-16 code units followed by a fallback character.
export function renderRichText(
  text: string,
  options: RichTextOptions = DEFAULT_RICH_TEXT_OPTIONS,
) {
  const spans =
    options.markdown === false
      ? plainTextToSpans(text)
      : parseMarkdownToSpans(text);
  const content = spans
    .map((span) => {
      const format =
        (span.bold ? "\\b" : "") +
        (span.italic ? "\\i" : "") +
        (span.strikethrough ? "\\strike" : "");
      const escaped = span.text
        .replace(/\r\n?/g, "\n")
        .replace(/[{}\\]|[^\x20-\x7e]/g, (c) => {
          if (c === "\n") return "\\par ";
          if (c === "\t") return "\\tab ";
          const n = c.charCodeAt(0);
          if (n >= 32 && n <= 126) return "\\" + c;
          return `\\u${n > 32767 ? n - 65536 : n}?`;
        });
      return `{${format}${format ? " " : ""}${escaped}}`;
    })
    .join("");
  return {
    plain: spans.map((s) => s.text).join(""),
    rtf: `{\\rtf1\\ansi\\uc1{\\fonttbl{\\f0 Helvetica;}}\\f0\\fs30 ${content}}`,
  };
}

// The preview branch exercises AppKit on a private pasteboard without touching Messages.
const pasteScript = `ObjC.import('AppKit');
ObjC.import('Foundation');
function run(argv){
 const payload=JSON.parse($.NSString.stringWithContentsOfFileEncodingError(argv[0],$.NSUTF8StringEncoding,null).js);
 const preview=argv[1]==='preview';
 const pb=preview?$.NSPasteboard.pasteboardWithUniqueName:$.NSPasteboard.generalPasteboard;
 try{
 const data=$(payload.rtf).dataUsingEncoding($.NSUTF8StringEncoding);
 if(!preview){
 const app=Application('Messages');app.activate();delay(1);
 const messages=Application('System Events').processes.byName('Messages');
 const target=()=>messages.frontmost()&&messages.windows[0].name()===argv[2];
 if(!target())return 'plain';
 pb.clearContents;
 if(!pb.setDataForType(data,$.NSPasteboardTypeRTF)||!pb.setStringForType(payload.plain,$.NSPasteboardTypeString))throw Error('Pasteboard write failed');
 const version=pb.changeCount;
 if(!target()||pb.changeCount!==version)throw Error('Destination changed');
 const events=Application('System Events');
 events.keystroke('v',{using:'command down'});delay(0.5);
 if(!target()||pb.changeCount!==version)throw Error('Destination changed');
 events.keyCode(36);return 'sent';
 }
 pb.clearContents;
 pb.setDataForType(data,$.NSPasteboardTypeRTF);pb.setStringForType(payload.plain,$.NSPasteboardTypeString);
 return pb.dataForType($.NSPasteboardTypeRTF).length===data.length&&pb.stringForType($.NSPasteboardTypeString).js===payload.plain?'preview':'failed';
 }finally{if(preview)pb.releaseGlobally;}
}`;

export async function pasteRichText(
  text: string,
  options: RichTextOptions,
  recipient?: string,
  signal?: AbortSignal,
) {
  const dir = await mkdtemp(join(tmpdir(), "imessage-rtf-"));
  try {
    const payload = join(dir, "formatted.json");
    await writeFile(payload, JSON.stringify(renderRichText(text, options)), {
      mode: 0o600,
    });
    const { stdout } = await execFileAsync(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        pasteScript,
        "--",
        payload,
        recipient ? "send" : "preview",
        recipient ?? "",
      ],
      { timeout: 30000, signal },
    );
    return stdout.trim();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

let clipboard = Promise.resolve();
export function sendRichTextMessage(
  chatGuid: string,
  text: string,
  options: RichTextOptions,
  signal?: AbortSignal,
) {
  const job = clipboard.then(async () => {
    if (!chatGuid.startsWith("iMessage;-;"))
      throw Error("Direct chat required");
    const recipient = recipientFromChatGuid(chatGuid);
    await openConversation(recipient, signal);
    const result = await pasteRichText(text, options, recipient, signal);
    // Fallback is safe only when the UI explicitly declined before touching the composer.
    if (result === "plain") return false;
    if (result !== "sent") throw Error("Unconfirmed UI send");
    return true;
  });
  clipboard = job.then(
    () => {},
    () => {},
  );
  return job;
}
