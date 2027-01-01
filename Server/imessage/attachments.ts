import { execFile } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  open,
  stat,
  rename,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { Attachment } from "./database.ts";

const run = promisify(execFile);
const MAX_EDGE = 1024;

export type Image = { mimeType: string; data: string };

// Only a file explicitly placed in this session's export directory may leave the Mac.
export async function exportFile(
  dir: string,
  session: string,
  name: string,
  destination: string,
) {
  if (
    !/^[a-zA-Z0-9-]+$/.test(session) ||
    name.startsWith(".") ||
    basename(name) !== name ||
    !name ||
    /[\x00-\x1f\\:]/.test(name)
  )
    throw Error("Invalid attachment name");
  const root = join(await realpath(dir), "workspace", "outgoing", session);
  await snapshot(join(root, name), destination, true);
}

// A new file with private permissions. Stream the open handle to keep video-sized files off the JS heap.
async function snapshot(
  source: string,
  destination: string,
  exporting = false,
) {
  const handle = await open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  const temp = destination + "." + randomUUID();
  try {
    const st = await handle.stat();
    if (
      !st.isFile() ||
      (exporting && st.nlink !== 1) ||
      !st.size ||
      (await realpath(source)) !== source
    )
      throw Error("Invalid attachment");
    const actual = await stat(source);
    if (st.dev !== actual.dev || st.ino !== actual.ino)
      throw Error("Attachment changed");
    await pipeline(
      handle.createReadStream(),
      createWriteStream(temp, { flags: "wx", mode: 0o600 }),
    );
    await rename(temp, destination);
  } finally {
    await handle.close();
    await rm(temp, { force: true });
  }
}

async function normalized(input: string) {
  const temp = await mkdtemp(join(tmpdir(), "imessage-image-"));
  try {
    const output = join(temp, "output.jpg");
    const { stdout } = await run(
      "/usr/bin/sips",
      ["-g", "pixelWidth", "-g", "pixelHeight", "-g", "format", input],
      { timeout: 15000 },
    );
    const width = Number(stdout.match(/pixelWidth:\s*(\d+)/)?.[1]),
      height = Number(stdout.match(/pixelHeight:\s*(\d+)/)?.[1]);
    const format = stdout.match(/format:\s*(\w+)/)?.[1];
    if (!width || !height || !format) throw Error("Unreadable image");
    const resize = Math.max(width, height) > MAX_EDGE;
    if (
      !resize &&
      ["png", "jpeg", "gif", "webp"].includes(format) &&
      (await stat(input)).size < 4 * 1024 * 1024
    )
      return {
        mimeType: `image/${format}`,
        data: await readFile(input, "base64"),
      };
    await run(
      "/usr/bin/sips",
      [
        ...(resize ? ["--resampleHeightWidthMax", String(MAX_EDGE)] : []),
        "-s",
        "format",
        "jpeg",
        "-s",
        "formatOptions",
        "80",
        input,
        "--out",
        output,
      ],
      { timeout: 30000 },
    );
    return { mimeType: "image/jpeg", data: await readFile(output, "base64") };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function prepareAttachments(
  source: Attachment[],
  dir: string,
  mode: "live" | "fixture",
  session: string,
  id: number,
) {
  const files: Attachment[] = [],
    images: Image[] = [];
  const base =
    mode === "fixture"
      ? join(dir, "fixture-attachments")
      : join(homedir(), "Library", "Messages", "Attachments");
  for (const [index, file] of source.entries()) {
    try {
      const input = await realpath(file.path);
      if (
        !input.startsWith((await realpath(base)) + "/") ||
        !/^[-a-zA-Z0-9]+$/.test(session)
      )
        throw Error("Invalid path");
      const folder = join(
        await realpath(dir),
        "workspace",
        "uploads",
        session,
        String(id),
      );
      await mkdir(folder, { recursive: true, mode: 0o700 });
      if ((await realpath(folder)) !== folder) throw Error("Linked folder");
      const path = join(
        folder,
        `${index}-${basename(input)
          .replace(/[^\p{L}\p{N}._-]/gu, "_")
          .slice(-100)}`,
      );
      await snapshot(input, path);
      files.push({ ...file, path });
      if (
        file.mimeType?.startsWith("image/") ||
        /\.(heic|heif|png|jpe?g|gif|webp|tiff?|bmp)$/i.test(input)
      ) {
        try {
          images.push(await normalized(path));
        } catch {
          files.push({ path: "[Image preview unavailable]", mimeType: null });
        }
      }
    } catch {
      files.push({ path: "[Attachment unavailable]", mimeType: null });
    }
  }
  return { files, images };
}
