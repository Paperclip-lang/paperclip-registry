import { open } from "node:fs/promises";

const block = 512;
const readmeLimit = 512 * 1024;
const readmeNames = ["readme.md", "readme.markdown", "readme", "readme.txt"];

// Releases use the uncompressed USTAR format written by the publisher.
export async function archiveReadme(path, archiveSize) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(block);
    let readme = null;
    let priority = readmeNames.length;
    for (let offset = 0; offset + block <= archiveSize;) {
      const { bytesRead } = await file.read(header, 0, block, offset);
      if (bytesRead !== block || header[0] === 0) break;
      const name = header.toString("ascii", 0, 100).split("\0")[0].toLowerCase();
      const octal = header.toString("ascii", 124, 136).split("\0")[0].trim();
      if (!/^[0-7]+$/.test(octal)) break;
      const size = Number.parseInt(octal, 8);
      const content = offset + block;
      if (content + size > archiveSize) break;
      const rank = readmeNames.indexOf(name);
      if (header[156] === 48 && rank >= 0 && rank < priority && size <= readmeLimit) {
        const bytes = Buffer.alloc(size);
        const { bytesRead } = await file.read(bytes, 0, size, content);
        if (bytesRead === size) {
          readme = bytes.toString("utf8");
          priority = rank;
          if (rank === 0) break;
        }
      }
      offset = content + Math.ceil(size / block) * block;
    }
    return readme;
  } finally {
    await file.close();
  }
}
