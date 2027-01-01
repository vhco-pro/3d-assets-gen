// Builds a Windows .ico file containing app/web/public/icon-192.png (PNG-in-ICO, supported since Windows Vista).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const src = join(root, "app", "web", "public", "icon-192.png");
const out = join(root, "dist", "asset-studio.ico");

const png = readFileSync(src);
const header = Buffer.alloc(22);
// ICONDIR (6 bytes): reserved=0, type=1 (ICO), count=1
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(1, 4);
// ICONDIRENTRY (16 bytes): 192x192, 0 palette, 0 reserved, 1 plane, 32 bpp, size, offset=22
header.writeUInt8(192, 6);
header.writeUInt8(192, 7);
header.writeUInt8(0, 8);
header.writeUInt8(0, 9);
header.writeUInt16LE(1, 10);
header.writeUInt16LE(32, 12);
header.writeUInt32LE(png.length, 14);
header.writeUInt32LE(22, 18);

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, Buffer.concat([header, png]));
console.log(`wrote ${out} (${String(png.length + header.length)} bytes)`);
