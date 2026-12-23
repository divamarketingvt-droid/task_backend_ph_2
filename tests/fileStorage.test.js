// Uploads to Cloudinary (stubbed): one file at a time, a failed upload is retried once,
// "too large" → 413 with the file's name, and nothing is left behind on failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.CLOUDINARY_URL = "";
process.env.CLOUDINARY_CLOUD_NAME = "demo";
process.env.CLOUDINARY_API_KEY = "k";
process.env.CLOUDINARY_API_SECRET = "s";

const { v2: cloudinary } = await import("cloudinary");
const { pushUploadsToCloud, MAX_UPLOAD_MB } = await import("../src/services/fileStorage.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "up-"));
const file = (name) => {
  const p = path.join(tmp, `${Date.now()}-${Math.random()}-${name}`);
  fs.writeFileSync(p, "data");
  return { path: p, filename: path.basename(p), originalname: name, size: 4 };
};
const run = async (files) => {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  let nexted = false;
  await pushUploadsToCloud("tasks")({ files }, res, () => { nexted = true; });
  return { nexted, res };
};

test("limit is 10 MB", () => assert.equal(MAX_UPLOAD_MB, 10));

test("two files: uploaded one after another; a failed first try is retried", async () => {
  let active = 0, maxActive = 0, calls = 0;
  cloudinary.uploader.upload = async () => {
    calls++;
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    if (calls === 1) throw new Error("socket hang up"); // first try of file 1 fails
    return {};
  };
  const files = [file("a.pdf"), file("b.pdf")];
  const { nexted } = await run(files);
  assert.equal(nexted, true);
  assert.equal(maxActive, 1);
  assert.equal(calls, 3);
  files.forEach((f) => assert.equal(fs.existsSync(f.path), false)); // temp copies removed
});

test("too large → 413 naming the file; files already stored are removed", async () => {
  const destroyed = [];
  cloudinary.uploader.destroy = async (id) => destroyed.push(id);
  cloudinary.uploader.upload = async (p) => {
    if (p.endsWith("big.pdf")) throw new Error("File size too large. Got 12000000. Maximum is 10485760.");
    return {};
  };
  const files = [file("ok.pdf"), file("big.pdf")];
  const { nexted, res } = await run(files);
  assert.equal(nexted, false);
  assert.equal(res.code, 413);
  assert.match(res.body.message, /big\.pdf/);
  assert.equal(destroyed.length, 1);
  files.forEach((f) => assert.equal(fs.existsSync(f.path), false));
});
