import {
  writeFileSync,
  readFileSync,
  mkdirSync,
  readdirSync,
  rmSync,
  renameSync,
  copyFileSync,
} from "node:fs";

const dir = ".tmp-sync-fs-check";
const started = Date.now();

rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });

// Basic sync read/write/stat path
writeFileSync(`${dir}/a.txt`, "one");
if (readFileSync(`${dir}/a.txt`, "utf8") !== "one") {
  throw new Error("sync read/write failed");
}

// Directory listing
mkdirSync(`${dir}/nested`, { recursive: true });
writeFileSync(`${dir}/nested/b.txt`, "two");
if (!readdirSync(`${dir}/nested`).includes("b.txt")) {
  throw new Error("readdir failed");
}

// Exact error code
let code = "";
try {
  readFileSync(`${dir}/missing.txt`);
} catch (error) {
  code = error.code;
}
if (code !== "ENOENT") throw new Error(`expected ENOENT, got ${code}`);

// Chunked large-file transfer
const large = new Uint8Array(2 * 1024 * 1024 + 17);
for (let index = 0; index < large.length; index += 1) {
  large[index] = index % 251;
}
writeFileSync(`${dir}/big.bin`, large);
const back = readFileSync(`${dir}/big.bin`);
if (back.length !== large.length || back[12345] !== large[12345]) {
  throw new Error("large file mismatch");
}

// Rename/copy/delete
renameSync(`${dir}/nested`, `${dir}/moved`);
copyFileSync(`${dir}/a.txt`, `${dir}/copy.txt`);
rmSync(dir, { recursive: true, force: true });

console.log(`sync fs check ok in ${Date.now() - started}ms`);
